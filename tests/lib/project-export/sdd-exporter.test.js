import { jest, describe, expect, test, afterEach } from '@jest/globals'
import archiver from 'archiver'
import http from 'http'
import { randomBytes } from 'crypto'
import { PassThrough, Readable } from 'stream'
import yauzl from 'yauzl'
import { models } from '../../../src/models/init-models.js'
import { appendStream } from '../../../src/lib/project-export/archive-stream.js'
import { SDDExporter } from '../../../src/lib/project-export/sdd-exporter.js'

const FILE_SIZE = 3 * 1024 * 1024
const FILE = randomBytes(FILE_SIZE)

// Stands in for S3: like S3, it drops a download that is left unread.
function startServer(idleMs) {
  const stats = { open: 0, maxOpen: 0 }
  const server = http.createServer((req, res) => {
    stats.open++
    stats.maxOpen = Math.max(stats.maxOpen, stats.open)
    res.on('close', () => stats.open--)
    res.setHeader('Content-Length', FILE_SIZE)
    let offset = 0
    let idle
    const write = () => {
      clearTimeout(idle)
      while (offset < FILE_SIZE) {
        const more = res.write(FILE.subarray(offset, offset + 65536))
        offset += 65536
        if (!more) {
          idle = setTimeout(() => res.destroy(), idleMs)
          res.once('drain', write)
          return
        }
      }
      res.end()
    }
    write()
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, stats, url: `http://127.0.0.1:${server.address().port}` })
    )
  })
}

const get = (url) =>
  new Promise((resolve, reject) => http.get(url, resolve).on('error', reject))

function makeExporter(count, openStream) {
  const exporter = new SDDExporter(1)
  exporter.getS3Client = () => ({})
  exporter.getMediaForDownload = async () =>
    Array.from({ length: count }, (_, i) => ({ media_id: i + 1 }))
  exporter.getMediaFileSize = () => FILE_SIZE
  exporter.getMediaFormat = () => 'TIFF'
  exporter.downloadMediaFromS3 = async (_client, item) => ({
    stream: await openStream(item),
    s3Key: `media_files/M${item.media_id}.tif`,
  })
  return exporter
}

// Reads the ZIP at a limited speed, as compressing and uploading to S3 would.
async function collectSlowly(stream, bytesPerPause = 128 * 1024) {
  const chunks = []
  let unpaused = 0
  for await (const chunk of stream) {
    chunks.push(chunk)
    unpaused += chunk.length
    if (unpaused >= bytesPerPause) {
      unpaused = 0
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
  }
  return Buffer.concat(chunks)
}

const zipEntries = (buffer) =>
  new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err)
      const entries = []
      zip.on('entry', (entry) => {
        entries.push([entry.fileName, entry.uncompressedSize])
        zip.readEntry()
      })
      zip.on('end', () => resolve(entries))
      zip.on('error', reject)
      zip.readEntry()
    })
  })

describe('adding S3 files to the project ZIP', () => {
  let server
  afterEach(() => {
    server?.closeAllConnections()
    server?.close()
    server = null
    jest.restoreAllMocks()
  })

  test('opens downloads one at a time, so none is dropped while waiting', async () => {
    const s3 = await startServer(1000)
    server = s3.server
    const exporter = makeExporter(5, () => get(s3.url))
    const archive = archiver('zip', { zlib: { level: 1 } })
    const output = new PassThrough()
    archive.pipe(output)
    const zip = collectSlowly(output)

    await exporter.addMediaFilesToArchive(archive)
    await archive.finalize()

    expect(await zipEntries(await zip)).toEqual(
      [1, 2, 3, 4, 5].map((i) => [`media/M${i}.tif`, FILE_SIZE])
    )
    expect(s3.stats.maxOpen).toBeLessThanOrEqual(2)
  }, 10000)

  // Runs the real exportAsZip with the database parts stubbed out.
  function exportWith(openStream) {
    jest
      .spyOn(models.Project, 'findByPk')
      .mockResolvedValue({ name: 'Test project' })
    const exporter = makeExporter(2, openStream)
    exporter.generateXML = async () => '<xml/>'
    exporter.getMatrices = async () => []
    exporter.getProjectDocuments = async () => []
    const output = new PassThrough()
    let ended = false
    output.on('end', () => (ended = true)).resume()
    return { done: exporter.exportAsZip(output), hasEnded: () => ended }
  }

  test('finishes the ZIP when every download works', async () => {
    const { done, hasEnded } = exportWith(() => Readable.from([FILE]))
    await done
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(hasEnded()).toBe(true)
  })

  test('fails, without ending the output, when a download breaks', async () => {
    const { done, hasEnded } = exportWith(() =>
      Readable.from(
        (async function* () {
          yield FILE.subarray(0, 65536)
          throw new Error('aborted')
        })()
      )
    )
    await expect(done).rejects.toThrow(/media\/M1\.tif to the ZIP: aborted/)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(hasEnded()).toBe(false)
  })

  test('fails when a download stops sending data', async () => {
    const archive = archiver('zip')
    archive.pipe(new PassThrough()).resume()
    const silent = new PassThrough()
    silent.write('start')
    await expect(
      appendStream(archive, silent, 'media/M1.tif', 100)
    ).rejects.toThrow(/media\/M1\.tif.*no data moved/)
    expect(silent.destroyed).toBe(true)
    archive.abort()
  })
})
