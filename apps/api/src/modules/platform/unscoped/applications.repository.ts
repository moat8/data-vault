import { randomBytes, createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { DbExecutor } from "../../../platform/db/database.js";
import { newUuidV7 } from "../../../platform/db/uuid.js";
import { platformApplications } from "../platform.table.js";

export const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const applicationFields = {
  client_id: platformApplications.id, name: platformApplications.name, callbacks: platformApplications.callbacks,
  disabled_at: platformApplications.disabledAt, created_at: platformApplications.createdAt, updated_at: platformApplications.updatedAt,
};
const nameSchema = z.string().trim().min(1).max(120);
const callbackSchema = z.string().max(2048).refine((value) => {
  if (!/^https:\/\//i.test(value) || /[\s\u0000-\u001f\u007f]/u.test(value)) return false;
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password && !value.split("/")[2]!.includes("@") && !url.hash && !value.includes("#") && !value.includes("*") && !url.hostname.includes("*"); }
  catch { return false; }
}, "Callback must be an absolute HTTPS URL without credentials or fragment");
export class ApplicationRegistrationError extends Error {}
export class ApplicationsRepository {
  constructor(private readonly db: DbExecutor) {}
  async list() {
    return {apps: await this.db.select(applicationFields).from(platformApplications).orderBy(platformApplications.createdAt, platformApplications.id)};
  }
  async show(id: string) {
    z.uuid().parse(id);
    const [app] = await this.db.select(applicationFields).from(platformApplications).where(eq(platformApplications.id, id));
    if (!app) throw new ApplicationRegistrationError("unknown application");
    return app;
  }
  async listCallbacks(id: string) {
    const app = await this.show(id);
    return {client_id: app.client_id, callbacks: app.callbacks};
  }
  async create(name: string) {
    const validName = nameSchema.parse(name);
    const secret = randomBytes(32).toString("base64url");
    const id = newUuidV7();
    await this.db.insert(platformApplications).values({id, name: validName, secretHash: digest(secret)});
    return {client_id: id, client_secret: secret};
  }
  async rename(id: string, name: string) {
    const validName = nameSchema.parse(name);
    await this.editable(id);
    const [renamed] = await this.db.update(platformApplications).set({name: validName, updatedAt: new Date()}).where(eq(platformApplications.id, id)).returning(applicationFields);
    return renamed!;
  }
  async rotateSecret(id: string) {
    await this.editable(id);
    const secret = randomBytes(32).toString("base64url");
    await this.db.update(platformApplications).set({secretHash: digest(secret), updatedAt: new Date()}).where(eq(platformApplications.id, id));
    return {client_id: id, client_secret: secret};
  }
  async disable(id: string) {
    z.uuid().parse(id);
    const [app] = await this.db.select().from(platformApplications).where(eq(platformApplications.id, id)).for("update");
    if (!app) throw new ApplicationRegistrationError("unknown application");
    if (!app.disabledAt) await this.db.update(platformApplications).set({disabledAt: new Date(), updatedAt: new Date()}).where(eq(platformApplications.id, id));
    return {client_id: id, disabled: true};
  }
  async addCallback(id: string, callback: string) {
    return this.changeCallback(id, callback, true);
  }
  async removeCallback(id: string, callback: string) {
    return this.changeCallback(id, callback, false);
  }
  private async changeCallback(id: string, callback: string, add: boolean) {
    callbackSchema.parse(callback);
    const app = await this.editable(id);
    const callbacks = add ? [...new Set([...app.callbacks, callback])] : app.callbacks.filter(url => url !== callback);
    await this.db.update(platformApplications).set({callbacks, updatedAt: new Date()}).where(eq(platformApplications.id, id));
    return {client_id: id, callbacks};
  }
  private async editable(id: string) {
    z.uuid().parse(id);
    const [app] = await this.db.select().from(platformApplications).where(eq(platformApplications.id, id)).for("update");
    if (!app) throw new ApplicationRegistrationError("unknown application");
    if (app.disabledAt) throw new ApplicationRegistrationError("application is disabled");
    return app;
  }
}
