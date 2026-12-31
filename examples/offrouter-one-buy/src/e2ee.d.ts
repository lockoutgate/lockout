declare module "@offrouter/mcp/dist/e2ee.js" {
  export type Key = { algo: string, public_key: string }
  export type Message = { role: "user", content: string }
  export interface Session {
    body: { model: string, messages: Message[] }
    headers: Record<string, string>
    applied(headers: Headers): boolean
    decryptChunk(chunk: unknown): Promise<{
      choices: { delta: { content?: string } }[]
    }>
  }
  export function chooseKey(keys: Key[]): Key | null
  export function encryptRequest(body: Session["body"], options: {
    key: Key, model: string
  }): Promise<Session>
  export const enclave: {
    keypair(algo: string): { secret: Uint8Array, public: string }
    openRequestField(algo: string, secret: Uint8Array, ciphertext: string,
      field: string, model: string, nonce: string, time: number): Promise<string>
    sealAnswerField(algo: string, client: string, text: string, field: string, id: string,
      model: string, nonce: string, time: number): Promise<string>
  }
}
