import { relayEvent } from './incoming.ts'

// Intent: TECH-9189 — the payload and the upsert result hold signer names and emails, so neither is logged.
test('logs the event and account ID but nothing from the payload or the upsert result', async () => {
  const spies = (['log', 'info', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {})
  )
  const upsert = vi.fn(async () => ({
    type: 'success',
    account: { resident: { firstName: 'Pat', lastName: 'Example', email: 'user@example.test' } },
  }))
  await relayEvent(
    {
      event: 'envelope-sent',
      data: {
        envelopeSummary: {
          customFields: { textCustomFields: [{ name: 'terrosAccountId', value: 'Account.example1' }] },
          recipients: { signers: [{ name: 'Pat Example', email: 'user@example.test' }] },
        },
      },
    } as never,
    { account: { upsert } } as never
  )
  expect(upsert).toHaveBeenCalledWith({
    account: { accountId: 'Account.example1', workflowTarget: 'envelope-sent' },
    requestType: 'update',
  })
  // Objects are serialized too: logging the payload or the upsert result directly would otherwise read as [object Object].
  const logged = spies
    .flatMap((spy) => spy.mock.calls.flat())
    .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
    .join('\n')
  expect(logged).toContain('envelope-sent')
  expect(logged).toContain('Account.example1')
  expect(logged).not.toContain('user@example.test')
  expect(logged).not.toContain('Pat')
  spies.forEach((spy) => spy.mockRestore())
})
