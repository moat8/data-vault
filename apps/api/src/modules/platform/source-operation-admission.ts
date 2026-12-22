import { Injectable, Inject } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { QueueService } from "../../platform/queue/queue.module.js";
import { RATE_LIMITER, type RateLimiter } from "../../platform/http/rate-limit.js";
import { ApiError } from "../../platform/http/api-error.js";

const LEASE_SCRIPT = `
local stamp = redis.call('TIME')
local now = stamp[1] * 1000 + math.floor(stamp[2] / 1000)
local deadline = tonumber(ARGV[3])
if ARGV[1] == 'release' then
  for _, key in ipairs(KEYS) do redis.call('ZREM', key, ARGV[2]) end
  return 1
end
if deadline <= now then return 0 end
if ARGV[1] == 'check' then
  for _, key in ipairs(KEYS) do
    if tonumber(redis.call('ZSCORE', key, ARGV[2])) ~= deadline then return 0 end
  end
  return 1
end
for index, key in ipairs(KEYS) do
  redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
  local cap = 4
  if index == 2 then cap = 2 end
  if redis.call('ZCARD', key) >= cap then return 0 end
end
for _, key in ipairs(KEYS) do
  redis.call('ZADD', key, deadline, ARGV[2])
  redis.call('PEXPIRE', key, deadline - now + 5000)
end
return 1
`;

@Injectable()
export class SourceOperationAdmission {
  constructor(private readonly queues: QueueService, @Inject(RATE_LIMITER) private readonly limiter: RateLimiter) {}
  async frequency(authorizationId: string): Promise<void> {
    if (!this.queues.isConfigured) throw unavailable();
    try {
      const verdict = await this.limiter.take(`source-operations:${authorizationId}`, {limit: 60, windowMs: 60_000});
      if (!verdict.allowed) throw new ApiError(429, "rate_limited", "Source operation rate exceeded", {retry_after_seconds: Math.max(1, Math.ceil(verdict.retryAfterMs / 1000))});
    } catch (error) {if (error instanceof ApiError) throw error; throw unavailable();}
  }
  async acquire(authorizationId: string, connectionId: string, deadline: number): Promise<{check(): Promise<void>; release(): Promise<void>}> {
    if (!this.queues.isConfigured) throw unavailable();
    const owner = randomUUID();
    const keys = [`${this.queues.prefix}:source-op:authorization:${authorizationId}`, `${this.queues.prefix}:source-op:connection:${connectionId}`];
    const command = async (action: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([this.queues.client.eval(LEASE_SCRIPT, 2, ...keys, action, owner, String(deadline)), new Promise<never>((_, reject) => {timer = setTimeout(() => reject(unavailable()), 2000);})]);
      } catch {throw unavailable();} finally {clearTimeout(timer);}
    };
    if (await command("acquire") !== 1) throw new ApiError(429, "rate_limited", "Source operation capacity exceeded", {retry_after_seconds: 1});
    return {
      check: async () => {if (Date.now() >= deadline || await command("check") !== 1) throw unavailable();},
      release: async () => {await command("release").catch(() => {});},
    };
  }
}
function unavailable() {return new ApiError(503, "source_operations_unavailable", "Source operations are unavailable");}
