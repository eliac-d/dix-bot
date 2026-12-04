
import { execFile } from 'child_process'
import { promisify } from 'util'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import { downloadContentFromMessage } from '@whiskeysockets/baileys'

const run = promisify(execFile)
const CANAL = '120363413904113167@newsletter'

const descargar = async q => {
    if (typeof q.download === 'function') return await q.download()
    const msg = q.msg || q.message?.audioMessage || q
    const stream = await downloadContentFromMessage(msg, 'audio')
    const chunks = []
    for await (const c of stream) chunks.push(c)
    return Buffer.concat(chunks)
}

export const sendAudioChannelModule = {
    category: 'owner',
    commands: {
        audiocanal: {
            name: 'audiocanal',
            alias: ['alcanal'],
            run: async (m, { conn, isROwner, args }) => {
                if (!isROwner) return

                const q = m.quoted
                const mime = q?.mimetype || q?.msg?.mimetype || ''
                if (!q || !/audio/.test(mime)) return m.reply('Responde a un audio con este comando.')

                const jid = (args || []).find(a => a.endsWith('@newsletter')) || CANAL
                const id = randomUUID()
                const inFile = path.join(os.tmpdir(), `${id}.in`)
                const outFile = path.join(os.tmpdir(), `${id}.ogg`)

                try {
                    const buffer = await descargar(q)
                    if (!buffer?.length) throw new Error('No se pudo descargar el audio')
                    fs.writeFileSync(inFile, buffer)

                    await run('ffmpeg', [
                        '-y', '-i', inFile, '-vn', '-map_metadata', '-1',
                        '-c:a', 'libopus', '-ac', '2', '-ar', '48000',
                        '-b:a', '160k', '-vbr', 'on', '-application', 'audio',
                        '-f', 'ogg', outFile
                    ])

                    const res = await conn.sendMessage(jid, {
                        audio: { url: outFile },
                        mimetype: 'audio/ogg; codecs=opus',
                        ptt: true,
                        waveform: new Uint8Array(64).map(() => Math.floor(Math.random() * 100))
                    })

                    await m.reply(`Audio enviado al canal.\nID: ${res?.key?.id || 'sin id'}`)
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