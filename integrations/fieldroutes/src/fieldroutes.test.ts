import { IntegrationError } from '@terros-inc/sdk'
import { fakeFieldRoutes, fakeSecrets } from './fakeFieldRoutes.ts'
import { FieldRoutesClient, fromPacificDateTime, lookup, readSecrets, toPacificDate } from './fieldroutes.ts'

describe('readSecrets', () => {
  it('accepts a pasted address and refuses a value that would send the key to another host', () => {
    expect(readSecrets({ ...fakeSecrets, subdomain: ' https://Acme.fieldroutes.com/ ' }).subdomain).toBe('acme')
    for (const subdomain of ['evil.example.test/x', 'acme.fieldroutes.com.evil.test', 'a b']) {
      expect(() => readSecrets({ ...fakeSecrets, subdomain })).toThrow(IntegrationError)
    }
  })

  it('names the missing secret set when one is blank', () => {
    expect(() => readSecrets({ ...fakeSecrets, authenticationToken: ' ' })).toThrow(/install secrets/)
  })
})

describe('FieldRoutesClient', () => {
  const limited = { status: 429, body: { success: false, errorMessage: 'Too many requests' } }

  it('waits and retries after a 429, doubling the wait, so a per-minute limit does not fail the run', async () => {
    const fr = fakeFieldRoutes({ fail: { 'customer/search': [limited, limited] } })

    await expect(fr.client.searchCustomerByLink('Account.example1')).resolves.toBeUndefined()

    expect(fr.calls).toHaveLength(3)
    expect(fr.sleeps).toEqual([2000, 4000])
  })

  it('fails after four attempts when FieldRoutes keeps answering 429', async () => {
    const fr = fakeFieldRoutes({ fail: { 'customer/search': [limited, limited, limited, limited] } })

    await expect(fr.client.searchCustomerByLink('Account.example1')).rejects.toThrow(/429/)
    expect(fr.calls).toHaveLength(4)
  })

  it('stops the run on a refused key instead of retrying it', async () => {
    const fr = fakeFieldRoutes()
    const client = new FieldRoutesClient({ ...fakeSecrets, authenticationToken: 'wrong' }, { fetch: fr.fetch })

    await expect(client.searchCustomerByLink('Account.example1')).rejects.toThrow(IntegrationError)
    expect(fr.calls).toHaveLength(1)
  })

  // A search that lost its serviceIDs filter would read every appointment of the company.
  it('stops on a reply that ignored a parameter', async () => {
    const fr = fakeFieldRoutes({ ignoredParams: ['serviceIDs'] })

    await expect(
      fr.client.searchAppointmentIds({ status: 1, serviceTypeId: 5, dateUpdated: '2026-12-01' })
    ).rejects.toThrow(/ignored the parameters serviceIDs/)
  })

  it('reads appointments in batches of 1,000 IDs', async () => {
    const appointments = Array.from({ length: 2500 }, (_, index) => ({
      appointmentID: 1000 + index,
      customerID: 1,
      type: 5,
      status: 1,
      dateUpdated: '2026-12-01 09:00:00',
    }))
    const fr = fakeFieldRoutes({ appointments })

    const found = await fr.client.getAppointments(appointments.map((a) => String(a.appointmentID)))

    expect(found).toHaveLength(2500)
    expect(fr.calls.map((call) => (call.body.appointmentIDs as number[]).length)).toEqual([1000, 1000, 500])
  })
})

describe('Pacific time', () => {
  it('names the Pacific day of an instant that is already the next day in UTC', () => {
    expect(toPacificDate(Date.parse('2026-12-02T03:30:00Z'))).toBe('2026-12-01')
  })

  it('reads a FieldRoutes date time as Pacific, in winter and in summer', () => {
    expect(fromPacificDateTime('2026-12-01 09:00:00')).toBe(Date.parse('2026-12-01T17:00:00Z'))
    expect(fromPacificDateTime('2026-07-01 09:00:00')).toBe(Date.parse('2026-07-01T16:00:00Z'))
    expect(fromPacificDateTime('')).toBeUndefined()
  })
})

describe('lookup', () => {
  it('matches a mapping key typed with other case or spaces', () => {
    expect(lookup({ ' no show ': 'S.noShow' }, 'No Show')).toBe('S.noShow')
    expect(lookup({ Completed: 'S.done' }, 'Cancelled')).toBeUndefined()
  })
})
