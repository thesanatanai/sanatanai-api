import { Resend } from "resend";
import type { Logger } from "pino";
import otpHtml from "./otpEmail.js";

export interface Mailer {
  sendOtp(to: string, otp: string): Promise<void>;
}

const subject = "Verify Your Email";

const otpText = (otp: string) =>
  `Confirm your email address\nSanatan AI\nWe're almost there!\n` +
  `Thank you for signing up for Sanatan AI. To verify your account, we just need to confirm your email address.\n` +
  `${otp}\nIf you didn't request this, ignore this email.`;

export function createResendMailer(apiKey: string, from: string): Mailer {
  const resend = new Resend(apiKey);
  return {
    async sendOtp(to, otp) {
      const { error } = await resend.emails.send({
        to,
        from,
        subject,
        html: otpHtml.replace("{{{OTP}}}", otp),
        text: otpText(otp),
      });
      if (error) throw new Error(`Resend rejected the email: ${error.message}`);
    },
  };
}

/** Prints the code to the log instead of sending it. For local development only. */
export function createConsoleMailer(logger: Logger): Mailer {
  return {
    async sendOtp(to, otp) {
      logger.warn({ to, otp }, "MAILER=console: this code was not emailed");
    },
  };
}
