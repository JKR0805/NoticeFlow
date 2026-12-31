import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * Fields every log line of the current request or job carries, so one notice can be followed from the upload through
 * the Python worker to Calendar. IDs only: never message text, tokens or file names.
 */
export interface LogContext { request_id?: string; job_id?: string; notice_id?: string; stage?: string }

const storage = new AsyncLocalStorage<LogContext>();

export const currentContext = (): LogContext => storage.getStore() ?? {};
/** Run `fn` with extra context fields. Nested calls inherit the outer ones. */
export const withContext = <T>(ctx: LogContext, fn: () => T): T => storage.run({ ...currentContext(), ...ctx }, fn);

const VALID = /^[A-Za-z0-9_-]{8,64}$/;
/** A caller may supply its own id, but only a harmless one: it ends up in logs and in the database. */
export const requestIdFrom = (header: string | undefined): string => (header && VALID.test(header) ? header : randomUUID());
export const currentRequestId = (): string => currentContext().request_id ?? randomUUID();
