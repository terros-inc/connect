import { handler } from './incoming.ts'

// Intent: TECH-9189 — the webhook payload holds signer names and emails, so it is never logged.
test('logs the event name but nothing from the payload', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  await handler({
    runId: 'ConnectRun.example',
    context: {
      payload: {
        event: 'envelope-sent',
        data: { envelopeSummary: { recipients: { signers: [{ name: 'Pat Example', email: 'user@example.test' }] } } },
      },
      config: { scriptConfig: {}, secrets: {} },
    },
  } as never)
  const logged = log.mock.calls.flat().join('\n')
  expect(logged).toContain('envelope-sent')
  expect(logged).not.toContain('user@example.test')
  expect(logged).not.toContain('Pat Example')
  log.mockRestore()
})
