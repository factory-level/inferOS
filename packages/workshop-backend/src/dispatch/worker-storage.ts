import type { WorkshopDatabase } from "./contract";

/** Production durable object storage. Workerd owns the outer transaction and its rollback. */
export function workshopStorage(storage: DurableObjectStorage): WorkshopDatabase {
  return {
    transactionSync: callback => storage.transactionSync(callback),
    exec: sql => storage.sql.exec(sql),
    prepare: sql => ({
      get: (...args) => storage.sql.exec(sql, ...args).toArray()[0],
      all: (...args) => storage.sql.exec(sql, ...args).toArray(),
      run: (...args) => storage.sql.exec(sql, ...args).toArray(),
    }),
  };
}
