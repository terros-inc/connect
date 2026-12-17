import {
  type AccountData,
  type AccountId,
  IntegrationError,
  type WebhookAuditProps,
  type WebhookPayload,
  wrapConnectHandler,
} from '@terros-inc/sdk'
import { addLead, findLeadId } from './api'
import type { SalesforceLeadAddRequest } from './model'

type ResidentDetails = {
  firstName?: string
  lastName?: string
  email?: string
  phone?: string
}

type WebhookAccountData = WebhookAuditProps &
  Omit<AccountData, 'accountId' | 'resident'> & {
    id: AccountId
    resident?: ResidentDetails
  }
type WebhookAccount = WebhookPayload<'Account', WebhookAccountData, 'id'>

type SalesforceScriptConfig = {
  leadType?: string
}

export const handler = wrapConnectHandler<WebhookAccount, void, SalesforceScriptConfig>(async (input, client) => {
  const { payload, config } = input.context
  const { secrets, scriptConfig } = config
  const { clientId, clientSecret, url } = secrets

  if (payload.action === 'remove') {
    console.log('Skipping: account removal webhooks are not sent to Salesforce')
    return
  }
  if (payload.data.externalLeadId) {
    console.log(`Skipping account ${payload.data.id}: already has externalLeadId ${payload.data.externalLeadId}`)
    return
  }

  if (!clientId) throw new IntegrationError('Missing Salesforce clientId')
  if (!clientSecret) throw new IntegrationError('Missing Salesforce clientSecret')
  if (!url) throw new IntegrationError('Missing Salesforce url')

  const leadInput = toSalesforceLead(payload, scriptConfig.leadType)
  if (!leadInput) {
    console.log(`Skipping account ${payload.data.id}: missing resident firstName, lastName, or email`)
    return
  }

  const salesforce = { clientId, clientSecret, url }
  let leadId = await findLeadId(salesforce, payload.data.id)
  if (leadId) {
    console.log(`Found Salesforce lead ${leadId} for account ${payload.data.id}, not creating another`)
  } else {
    console.log(`Creating Salesforce lead for account ${payload.data.id}`)
    leadId = (await addLead(salesforce, leadInput)).id
    console.log(`Created Salesforce lead ${leadId} for account ${payload.data.id}`)
  }

  try {
    await client.account.update({
      account: {
        accountId: payload.data.id,
        externalLeadId: leadId,
      },
    })
  } catch (err) {
    const { message } = err instanceof Error ? err : { message: String(err) }
    throw new Error(
      `Salesforce lead ${leadId} exists for account ${payload.data.id} but failed to save externalLeadId back to the account (the next run finds the lead and saves it again): ${message}`
    )
  }

  console.log(`Saved externalLeadId ${leadId} on account ${payload.data.id}`)
})

function toSalesforceLead(account: WebhookAccount, leadType?: string): SalesforceLeadAddRequest | undefined {
  if (account.action === 'remove') return

  const { resident, location } = account.data
  if (!resident?.firstName || !resident?.lastName || !resident?.email) return

  return {
    FirstName: resident.firstName,
    LastName: resident.lastName,
    Email: resident.email,
    Company: `${resident.firstName} ${resident.lastName}`,
    Street: location?.line1,
    City: location?.locality,
    State: location?.countrySubd,
    PostalCode: location?.postal1,
    Latitude_Longitude__latitude__s: location?.latlng?.latitude,
    Latitude_Longitude__longitude__s: location?.latlng?.longitude,
    Phone: resident.phone,
    Spotio_ID__c: account.data.id,
    Lead_Type__c: leadType,
    Lead_Setter__c: account.data.owner ? `${account.data.owner.firstName} ${account.data.owner.lastName}` : undefined,
    Closer__c: account.data.closer ? `${account.data.closer.firstName} ${account.data.closer.lastName}` : undefined,
  }
}
