// Stands in for resend: every client records the mail it is asked to send and
// resolves to the answer the test set, as the SDK does for API failures too.
export const mails: unknown[] = [];

type SendResult = { data: unknown; error: unknown };
const SENT: SendResult = { data: { id: 'fake-email' }, error: null };
let result: SendResult = SENT;

/** What every later send resolves to; with no argument, success again. */
export function setSendResult(next: SendResult = SENT): void {
  result = next;
}

export class Resend {
  emails = {
    send: async (mail: unknown) => {
      mails.push(mail);
      return result;
    },
  };
}
