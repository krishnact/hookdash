import nodemailer from 'nodemailer';
import type { Pool } from 'pg';
import { z } from 'zod';

const SMTP_SETTINGS_KEY = 'smtp_settings';

export const smtpSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  host: z.string().trim().max(255).default(''),
  port: z.number().int().min(1).max(65535).default(587),
  secure: z.boolean().default(false),
  username: z.string().trim().max(255).default(''),
  password: z.string().max(500).optional(),
  from_email: z.string().trim().max(255).default(''),
  app_base_url: z.string().trim().max(500).default(''),
});

export interface SmtpConfig {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
  from_email: string;
  app_base_url: string;
}

export interface SmtpPublicConfig {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  has_password: boolean;
  from_email: string;
  app_base_url: string;
  configured: boolean;
  source: 'database' | 'env' | 'none';
}

function readEnvSmtpConfig(env: NodeJS.ProcessEnv = process.env): SmtpConfig {
  const host = (env.SMTP_HOST ?? '').trim();
  const portRaw = Number(env.SMTP_PORT ?? '587');
  const port = Number.isInteger(portRaw) && portRaw >= 1 && portRaw <= 65535 ? portRaw : 587;
  const secure = ['true', '1', 'yes'].includes((env.SMTP_SECURE ?? '').trim().toLowerCase()) || port === 465;
  const username = (env.SMTP_USER ?? '').trim();
  const password = env.SMTP_PASS ?? '';
  const fromEmail = (env.SMTP_FROM ?? username).trim();
  const appBaseUrl = (env.APP_BASE_URL ?? '').trim().replace(/\/+$/, '');
  return {
    enabled: Boolean(host && fromEmail),
    host,
    port,
    secure,
    username,
    password,
    from_email: fromEmail,
    app_base_url: appBaseUrl,
  };
}

export async function getSmtpConfig(db: Pool): Promise<{ config: SmtpConfig; source: 'database' | 'env' | 'none' }> {
  const envCfg = readEnvSmtpConfig();
  try {
    const res = await db.query<{ value: string }>(
      'SELECT value FROM settings WHERE key = $1 LIMIT 1',
      [SMTP_SETTINGS_KEY],
    );
    const raw = res.rows[0]?.value;
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SmtpConfig>;
      const config: SmtpConfig = {
        enabled: parsed.enabled === true,
        host: typeof parsed.host === 'string' ? parsed.host.trim() : envCfg.host,
        port: typeof parsed.port === 'number' ? parsed.port : envCfg.port,
        secure: typeof parsed.secure === 'boolean' ? parsed.secure : envCfg.secure,
        username: typeof parsed.username === 'string' ? parsed.username.trim() : envCfg.username,
        password: typeof parsed.password === 'string' ? parsed.password : envCfg.password,
        from_email: typeof parsed.from_email === 'string' ? parsed.from_email.trim() : envCfg.from_email,
        app_base_url: typeof parsed.app_base_url === 'string'
          ? parsed.app_base_url.trim().replace(/\/+$/, '')
          : envCfg.app_base_url,
      };
      return { config, source: 'database' };
    }
  } catch {
    // Fall back to env config if settings table read fails.
  }
  return { config: envCfg, source: envCfg.enabled ? 'env' : 'none' };
}

export async function getSmtpPublicConfig(db: Pool): Promise<SmtpPublicConfig> {
  const { config, source } = await getSmtpConfig(db);
  return {
    enabled: config.enabled,
    host: config.host,
    port: config.port,
    secure: config.secure,
    username: config.username,
    has_password: Boolean(config.password),
    from_email: config.from_email,
    app_base_url: config.app_base_url,
    configured: Boolean(config.enabled && config.host && config.from_email),
    source,
  };
}

export async function saveSmtpConfig(
  db: Pool,
  input: z.infer<typeof smtpSettingsSchema>,
): Promise<SmtpPublicConfig> {
  const current = await getSmtpConfig(db);
  const next: SmtpConfig = {
    enabled: input.enabled,
    host: input.host,
    port: input.port,
    secure: input.secure,
    username: input.username,
    // Keep existing password when omitted/empty unless explicitly cleared by disabling.
    password: input.password !== undefined && input.password !== '' ? input.password : current.config.password,
    from_email: input.from_email,
    app_base_url: input.app_base_url.replace(/\/+$/, ''),
  };
  await db.query(
    `INSERT INTO settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [SMTP_SETTINGS_KEY, JSON.stringify(next)],
  );
  return getSmtpPublicConfig(db);
}

function createTransport(config: SmtpConfig) {
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    ...(config.username
      ? {
          auth: {
            user: config.username,
            pass: config.password,
          },
        }
      : {}),
  });
}

export async function sendInvitationEmail(
  db: Pool,
  input: {
    to: string;
    organizationName: string;
    role: string;
    acceptUrl: string;
    expiresAt: string;
    invitedBy?: string | null;
  },
): Promise<{ sent: boolean; error?: string }> {
  const { config } = await getSmtpConfig(db);
  if (!config.enabled || !config.host || !config.from_email) {
    return { sent: false };
  }
  try {
    const transporter = createTransport(config);
    const inviter = input.invitedBy ? ` by ${input.invitedBy}` : '';
    const subject = `You're invited to join ${input.organizationName} on HookRelay`;
    const text = [
      `You have been invited${inviter} to join the "${input.organizationName}" organization on HookRelay with the "${input.role}" role.`,
      '',
      `Accept your invitation here:`,
      input.acceptUrl,
      '',
      `This invitation expires on ${new Date(input.expiresAt).toUTCString()}.`,
    ].join('\n');
    await transporter.sendMail({
      from: config.from_email,
      to: input.to,
      subject,
      text,
    });
    return { sent: true };
  } catch (err) {
    return { sent: false, error: (err as Error).message || 'SMTP send failed.' };
  }
}

export async function testSmtpConnection(
  db: Pool,
  to?: string,
): Promise<{ ok: boolean; error?: string }> {
  const { config } = await getSmtpConfig(db);
  if (!config.host || !config.from_email) {
    return { ok: false, error: 'SMTP host and from_email must be configured.' };
  }
  try {
    const transporter = createTransport(config);
    await transporter.verify();
    if (to && to.trim()) {
      await transporter.sendMail({
        from: config.from_email,
        to: to.trim(),
        subject: 'HookRelay SMTP test email',
        text: 'Your HookRelay SMTP configuration is working correctly.',
      });
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'SMTP verification failed.' };
  }
}
