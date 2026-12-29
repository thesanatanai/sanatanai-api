import { Resend } from "resend";
import type { Logger } from "pino";
import otpHtml from "./otpEmail.js";
import type { ConfirmAction } from "../lib/schemas.js";

/** What a code is good for. It works for nothing else. */
export type CodePurpose = "signin" | ConfirmAction;

export interface Mailer {
  sendOtp(to: string, otp: string, purpose: CodePurpose): Promise<void>;
}

/** The email says what the code does, so a person can tell what they are about to allow. */
const emails: Record<CodePurpose, { subject: string; title: string; message: string }> = {
  signin: {
    subject: "Your sign-in code",
    title: "We're almost there!",
    message: "Use this code to sign in to Sanatan AI.",
  },
  logout_all: {
    subject: "Code to sign out of all devices",
    title: "Sign out everywhere",
    message: "Use this code to sign out of Sanatan AI on all your devices.",
  },
  delete_account: {
    subject: "Code to delete your account",
    title: "Delete your account",
    message: "Use this code to permanently delete your Sanatan AI account. Do not share it with anyone.",
  },
};

export function createResendMailer(apiKey: string, from: string): Mailer {
  const resend = new Resend(apiKey);
  return {
    async sendOtp(to, otp, purpose) {
      const { subject, title, message } = emails[purpose];
      const { error } = await resend.emails.send({
        to,
        from,
        subject,
        html: otpHtml.replace("{{{TITLE}}}", title).replace("{{{MESSAGE}}}", message).replace("{{{OTP}}}", otp),
        text: `Sanatan AI\n${title}\n${message}\n${otp}\nIf you didn't request this, ignore this email.`,
      });
      if (error) throw new Error(`Resend rejected the email: ${error.message}`);
    },
  };
}

/** Prints the code to the log instead of sending it. For local development only. */
export function createConsoleMailer(logger: Logger): Mailer {
  return {
    async sendOtp(to, otp, purpose) {
      logger.warn({ to, otp, purpose }, "MAILER=console: this code was not emailed");
    },
  };
}
