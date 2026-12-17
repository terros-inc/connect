import { type AccountId, type TerrosClient, wrapConnectHandler } from '@terros-inc/sdk'

type DocusignWebhookPayload = {
  event?: string
  data?: {
    envelopeSummary?: {
      customFields?: {
        textCustomFields?: { name: string; value: string }[]
      }
    }
  }
}

export const handler = wrapConnectHandler<DocusignWebhookPayload>((input, client) =>
  relayEvent(input.context.payload, client)
)

// The payload and the upsert result hold signer names and emails, so only the event and the account ID are logged.
export async function relayEvent(
  payload: DocusignWebhookPayload,
  client: Pick<TerrosClient, 'account'>
): Promise<void> {
  const dsEvent = payload.event
  console.log(`Incoming Docusign webhook event: ${dsEvent}`)
  if (!dsEvent) {
    console.log('Skipping: no event name in payload')
    return
  }

  const accountId = findTerrosAccountId(payload)
  if (!accountId) {
    console.log('No terrosAccountId custom field on envelope — ignoring (not a Terros-sent envelope)')
    return
  }

  const response = await client.account.upsert({
    account: {
      accountId: accountId as AccountId,
      workflowTarget: dsEvent,
    },
    requestType: 'update',
  })

  console.log(`Moved account ${accountId} on ${dsEvent}: ${response.type}`)
}

function findTerrosAccountId(payload: DocusignWebhookPayload): string | undefined {
  const textFields = payload?.data?.envelopeSummary?.customFields?.textCustomFields || []
  const match = textFields.find((f) => f.name === 'terrosAccountId')
  return match?.value
}
