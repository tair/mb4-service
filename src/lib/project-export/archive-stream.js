import { Transform } from 'stream'
import { pipeline } from 'stream/promises'

// Long enough for a slow reader; far shorter than the hours a dead download used to hang.
export const STALL_TIMEOUT_MS = 5 * 60 * 1000

/**
 * Add a stream to an archive and wait until all of it has been read.
 *
 * archiver compresses one entry at a time, and S3 drops a download that is left
 * unread for a few minutes. So open each download only after this resolves for
 * the one before it. archiver also ignores errors on the streams it is given and
 * waits forever for them to end; this rejects instead, as it does when no data
 * has moved for `stallTimeoutMs`. The archive is then incomplete: abort it.
 *
 * @param {import('archiver').Archiver} archive
 * @param {import('stream').Readable} source
 * @param {string} name - The entry's path in the archive
 * @param {number} [stallTimeoutMs]
 */
export async function appendStream(
  archive,
  source,
  name,
  stallTimeoutMs = STALL_TIMEOUT_MS
) {
  const controller = new AbortController()
  let stalled = false
  const onStall = () => {
    stalled = true
    controller.abort()
  }
  let timer = setTimeout(onStall, stallTimeoutMs)
  const body = new Transform({
    transform(chunk, _encoding, done) {
      clearTimeout(timer)
      timer = setTimeout(onStall, stallTimeoutMs)
      done(null, chunk)
    },
  })

  try {
    archive.append(body, { name })
    await pipeline(source, body, { signal: controller.signal })
  } catch (error) {
    const reason = stalled
      ? `no data moved for ${Math.round(stallTimeoutMs / 1000)} seconds`
      : error.message
    throw new Error(`Could not add ${name} to the ZIP: ${reason}`, {
      cause: error,
    })
  } finally {
    clearTimeout(timer)
  }
}
