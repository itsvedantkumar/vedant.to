// Stands in for resend: every client records the mail it is asked to send.
export const mails: unknown[] = [];

export class Resend {
  emails = {
    send: async (mail: unknown) => {
      mails.push(mail);
      return {};
    },
  };
}
