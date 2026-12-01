import type { Cloud } from './types'

export class RequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

export async function request(url: string, init?: RequestInit) {
  const response = await fetch(url, init)
  if (!response.ok) {
    const data = await response.json().catch(() => undefined)
    throw new RequestError(data?.error ?? 'The local server could not complete the request.', response.status)
  }
  return response
}

export async function buffer(url: string, byteLength?: number) {
  const bytes = await (await request(url)).arrayBuffer()
  if (byteLength !== undefined && bytes.byteLength !== byteLength) {
    throw Error('The server returned an incomplete point buffer.')
  }
  return bytes
}

export function cloudUrl(dataset: Cloud) {
  return '/api/plots/' + dataset.id
}
