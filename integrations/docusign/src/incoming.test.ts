import { relayEvent } from './incoming.ts'

// Intent: TECH-9189 — the payload and the upsert result hold signer names and emails, so neither is logged.
test('logs the event and account ID but nothing from the payload or the upsert result', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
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
  const logged = log.mock.calls.flat().join('\n')
  expect(logged).toContain('envelope-sent')
  expect(logged).toContain('Account.example1')
  expect(logged).not.toContain('user@example.test')
  expect(logged).not.toContain('Pat')
  log.mockRestore()
})
