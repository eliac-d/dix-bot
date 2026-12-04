import { execFile } from 'child_process'
import { promisify } from 'util'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import { downloadContentFromMessage } from '@whiskeysockets/baileys'

const run = promisify(execFile)

const descargarVideo = async q => {
    if (typeof q.download === 'function') return await q.download()
    const msg = q.msg || q.message?.videoMessage || q
    const stream = await downloadContentFromMessage(msg, 'video')
    const chunks = []
    for await (const c of stream) chunks.push(c)
    return Buffer.concat(chunks)
}

const detectarRecorte = async (inFile, { stderr }) => {
    const matches = [...stderr.matchAll(/crop=(\d+:\d+:\d+:\d+)/g)]
    if (matches.length) return matches[matches.length - 1][1]

    const res = await run('ffmpeg', [
        '-hide_banner',
        '-ss', '00:00:01',
        '-t', '6',
        '-i', inFile,
        '-vf', 'cropdetect=24:16:0',
        '-f', 'null',
        '-'
    ]).catch(e => e)

    const text = res?.stderr || ''
    const found = [...text.matchAll(/crop=(\d+:\d+:\d+:\d+)/g)]
    return found.length ? found[found.length - 1][1] : null
}

export const cleanVideoModule = {
    category: 'tools',
    commands: {
        sinfondo: {
            name: 'xx',
            alias: ['recortar', 'cropvid'],
            run: async (m, { conn }) => {
                const q = m.quoted
                const mime = q?.mimetype || q?.msg?.mimetype || ''
                if (!q || !/video/.test(mime)) return m.reply('Responde a un video con este comando.')

                const id = randomUUID()
                const inFile = path.join(os.tmpdir(), `${id}.mp4`)
                const outFile = path.join(os.tmpdir(), `${id}_clean.mp4`)

                try {
                    const buffer = await descargarVideo(q)
                    if (!buffer?.length) throw new Error('No se pudo descargar el video')
                    fs.writeFileSync(inFile, buffer)

                    const probe = await run('ffmpeg', [
                        '-hide_banner',
                        '-i', inFile,
                        '-vf', 'cropdetect=24:16:0',
                        '-f', 'null',
                        '-'
                    ]).catch(e => e)

                    const crop = await detectarRecorte(inFile, probe)
                    const vf = crop
                        ? `crop=${crop},scale=trunc(iw/2)*2:trunc(ih/2)*2`
                        : 'scale=trunc(iw/2)*2:trunc(ih/2)*2'

                    await run('ffmpeg', [
                        '-y',
                        '-hide_banner',
                        '-loglevel', 'error',
                        '-i', inFile,
                        '-vf', vf,
                        '-c:v', 'libx264',
                        '-crf', '22',
                        '-preset', 'veryfast',
                        '-pix_fmt', 'yuv420p',
                        '-c:a', 'aac',
                        '-b:a', '128k',
                        '-movflags', '+faststart',
                        outFile
                    ])

                    await conn.sendMessage(
                        m.chat || m.key.remoteJid,
                        {
                            video: { url: outFile },
                            mimetype: 'video/mp4',
                            caption: 'Listo.'
                        },
                        { quoted: m }
                    )
                } catch (e) {
                    console.error(e)
                    await m.reply(`Error: ${e.message || e}`)
                } finally {
                    for (const f of [inFile, outFile]) try { fs.unlinkSync(f) } catch {}
                }
            }
        }
    }
}