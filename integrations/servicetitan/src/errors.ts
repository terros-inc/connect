// A failure that cannot succeed on a later run with the same input: bad config or credentials, a malformed job
// link, a ServiceTitan 4xx or invalid response, or an ambiguous create. The entrypoint logs it and returns normally,
// so a platform redelivery (if one is ever added for thrown scripts) does not replay it. Other errors are rethrown.
export class PermanentError extends Error {
  override name = 'PermanentError'
}

// A create ServiceTitan refused, so nothing was saved and a claim held for it can be given back.
export class CreateRejectedError extends PermanentError {
  override name = 'CreateRejectedError'
}

// A create whose answer is unknown (timeout, 5xx, invalid response): the record may exist, so its claim must stay.
export class CreateUnknownError extends PermanentError {
  override name = 'CreateUnknownError'
}
