import {
  afterEach,
  beforeAll,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals'
import fs from 'fs'
import os from 'os'
import path from 'path'

// The controller's config requires DataCite settings at load time.
for (const name of [
  'DATACITE_USERNAME',
  'DATACITE_PASSWORD',
  'DATACITE_SHOULDER',
  'DATACITE_HOSTNAME',
  'DATACITE_URL_PATH',
]) {
  globalThis.process.env[name] = globalThis.process.env[name] || 'test'
}

const axiosPost = jest.fn()
jest.unstable_mockModule('axios', () => ({ default: { post: axiosPost } }))

let processPdf, startPdfJob, getPdfJob, clearJobs

beforeAll(async () => {
  const controller = await import('controllers/matrix-controller.js')
  processPdf = controller.processPdf
  startPdfJob = controller.startPdfJob
  getPdfJob = controller.getPdfJob
  clearJobs = (await import('services/curator-pdf-job-service.js')).clearJobs
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  axiosPost.mockReset()
  clearJobs()
})

// A multer-style request: an uploaded file on disk and a null-prototype body.
function uploadRequest(fields) {
  const filePath = path.join(
    os.tmpdir(),
    `process-pdf-test-${globalThis.process.pid}-${Math.random().toString(36).slice(2)}`
  )
  fs.writeFileSync(filePath, '%PDF-1.4 test')
  const body = Object.assign(Object.create(null), fields)
  return {
    file: {
      path: filePath,
      originalname: 'characters.pdf',
      mimetype: 'application/pdf',
    },
    body,
    params: {},
  }
}

function mockResponse() {
  const res = { statusCode: 200, body: undefined }
  res.status = (code) => {
    res.statusCode = code
    return res
  }
  res.json = (body) => {
    res.body = body
    return res
  }
  return res
}

const settle = () => new Promise((resolve) => globalThis.setImmediate(resolve))

// The job's status once it stops running; finishing includes removing the upload.
async function finishedJob(jobId) {
  for (let i = 0; i < 200; i++) {
    const res = mockResponse()
    await getPdfJob({ params: { jobId } }, res)
    if (res.body.status !== 'running') {
      return res.body
    }
    await settle()
  }
  throw new Error(`job ${jobId} did not finish`)
}

describe.each([
  ['processPdf', () => processPdf],
  ['startPdfJob', () => startPdfJob],
])('%s rejects malformed fields', (_name, handler) => {
  test.each([
    // name[x]=1 makes multer build an object, which parseInt cannot convert.
    ['total_characters', Object.assign(Object.create(null), { x: '1' })],
    // A repeated field arrives as an array, which the curator form rejects.
    ['page_range', ['all', 'all']],
    ['zero_indexed', ['false', 'true']],
    ['extraction_model', Object.assign(Object.create(null), { a: 'b' })],
  ])('%s that is not a single value', async (field, value) => {
    const req = uploadRequest({ [field]: value })
    const res = mockResponse()

    await handler()(req, res)

    expect(res.statusCode).toBe(400)
    expect(res.body).toEqual({
      success: false,
      message: `${field} must be a single value`,
    })
    expect(fs.existsSync(req.file.path)).toBe(false)
    expect(axiosPost).not.toHaveBeenCalled()
  })
})

describe('process-pdf handlers', () => {
  test('processPdf returns the curator response and removes the upload', async () => {
    axiosPost.mockResolvedValue({ data: { success: true, character_states: [] } })
    const req = uploadRequest({ total_characters: '24', page_range: 'all' })
    const res = mockResponse()

    await processPdf(req, res)

    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ success: true, character_states: [] })
    expect(fs.existsSync(req.file.path)).toBe(false)
  })

  test('processPdf passes a curator error through and removes the upload', async () => {
    axiosPost.mockRejectedValue(
      Object.assign(new Error('Request failed'), {
        response: { status: 500, data: { detail: 'Gemini returned no text' } },
      })
    )
    const req = uploadRequest({ total_characters: '24' })
    const res = mockResponse()

    await processPdf(req, res)

    expect(res.statusCode).toBe(500)
    expect(res.body.message).toBe('Gemini returned no text')
    expect(fs.existsSync(req.file.path)).toBe(false)
  })

  test('a job runs in the background and reports its result', async () => {
    axiosPost.mockResolvedValue({ data: { success: true, character_states: [] } })
    const req = uploadRequest({ total_characters: '24' })
    const startRes = mockResponse()

    await startPdfJob(req, startRes)

    expect(startRes.statusCode).toBe(202)
    expect(await finishedJob(startRes.body.jobId)).toMatchObject({
      success: true,
      status: 'done',
      result: { success: true, character_states: [] },
    })
    expect(fs.existsSync(req.file.path)).toBe(false)
  })

  test('a failed job reports the status and body processPdf would return', async () => {
    axiosPost.mockRejectedValue(
      Object.assign(new Error('Request failed'), {
        response: { status: 500, data: { detail: 'Gemini returned no text' } },
      })
    )
    const req = uploadRequest({ total_characters: '24' })
    const startRes = mockResponse()

    await startPdfJob(req, startRes)

    expect(await finishedJob(startRes.body.jobId)).toMatchObject({
      status: 'failed',
      httpStatus: 500,
      error: { success: false, message: 'Gemini returned no text' },
    })
    expect(fs.existsSync(req.file.path)).toBe(false)
  })

  test('an unknown job returns 404', async () => {
    const res = mockResponse()

    await getPdfJob({ params: { jobId: 'no-such-job' } }, res)

    expect(res.statusCode).toBe(404)
  })
})
