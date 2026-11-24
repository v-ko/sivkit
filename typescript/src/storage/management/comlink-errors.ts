import * as Comlink from 'comlink';
import {
    SyncErrorCode,
    SyncRejectedError,
    SyncUnknownError,
} from '../sync/SyncedStore';
import { SchemaVersionMismatchError } from '../repository/VcsAdapter';
import {
    ProjectStorageLifecycleError,
    RepositoryConfigMismatchError,
} from './StorageService';

let registered = false;

/**
 * Extend Comlink's built-in `throw` transfer handler so storage/sync error
 * subclasses keep their class identity and custom fields across a SharedWorker
 * MessagePort.
 */
export function registerStorageComlinkErrorHandler(): void {
    if (registered) return;
    const base = Comlink.transferHandlers.get('throw') as Comlink.TransferHandler<any, any> | undefined;
    if (!base) return;
    registered = true;

    Comlink.transferHandlers.set('throw', {
        canHandle: (value: unknown): value is unknown => base.canHandle(value),
        serialize(thrown: any) {
            const [serialized, transferables] = base.serialize(thrown);
            const value = thrown?.value;
            if (serialized?.isError && value instanceof Error) {
                if (value instanceof SyncRejectedError) {
                    serialized.value.code = value.code;
                } else if (value instanceof SchemaVersionMismatchError) {
                    serialized.value.localVersion = value.localVersion;
                    serialized.value.remoteVersion = value.remoteVersion;
                }
            }
            return [serialized, transferables];
        },
        deserialize(serialized: any) {
            if (serialized?.isError) {
                const v = serialized.value;
                let err: Error | null = null;
                if (v.name === 'SyncRejectedError') {
                    err = new SyncRejectedError(v.message, v.code as SyncErrorCode);
                } else if (v.name === 'SyncUnknownError') {
                    err = new SyncUnknownError(v.message);
                } else if (v.name === 'SchemaVersionMismatchError') {
                    err = new SchemaVersionMismatchError(v.localVersion, v.remoteVersion, v.message);
                } else if (v.name === 'ProjectStorageLifecycleError') {
                    err = new ProjectStorageLifecycleError('');
                    err.message = v.message;
                } else if (v.name === 'RepositoryConfigMismatchError') {
                    err = new RepositoryConfigMismatchError(v.message);
                }
                if (err) {
                    if (v.stack) err.stack = v.stack;
                    throw err;
                }
            }
            return base.deserialize(serialized);
        },
    });
}
