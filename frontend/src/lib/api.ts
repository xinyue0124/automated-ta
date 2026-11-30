import axios from 'axios'

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:3001'

const api = axios.create({
  baseURL: `${API_URL}/api`,
  headers: {
    'Content-Type': 'application/json'
  }
})

// Add auth token to requests
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('auth-token')
  if (token) {
    config.headers.Authorization = `Bearer ${token}`
  }
  return config
})

export default api


export interface StreamHandlers<M> {
  onUser: (message: M) => void
  onDelta: (text: string) => void
  onDone: (message: M) => void
}

// POST a chat message to the streaming endpoint and read its server-sent events.
// axios cannot read a response body as it arrives in the browser, so this uses fetch.
export async function streamMessage<M>(sessionId: string, content: string, handlers: StreamHandlers<M>) {
  const res = await fetch(`${API_URL}/api/chat/sessions/${sessionId}/messages/stream`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${localStorage.getItem('auth-token') ?? ''}`
    },
    body: JSON.stringify({ content })
  })
  if (!res.ok || !res.body) throw new Error(`Send failed: ${res.status}`)

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let end
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const event = block.match(/^event: (\w+)/m)?.[1]
      const data = JSON.parse(block.match(/^data: (.*)$/m)?.[1] ?? 'null')
      if (event === 'user') handlers.onUser(data.userMessage)
      else if (event === 'delta') handlers.onDelta(data.text)
      else if (event === 'done') handlers.onDone(data.aiMessage)
      else if (event === 'error') throw new Error(data.error)
    }
  }
}
