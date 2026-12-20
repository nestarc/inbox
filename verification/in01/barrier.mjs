import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

// The callback returns before the real COMMIT. The outer promise resolves afterwards.
export function intercept(prisma, hooks) {
  return new Proxy(prisma, {
    get(target, prop) {
      if (prop !== "$transaction")
        return typeof target[prop] === "function"
          ? target[prop].bind(target)
          : target[prop];
      return async (fn, options) => {
        let pid;
        const result = await prisma.$transaction(async (tx) => {
          [{ pid }] = await tx.$queryRawUnsafe("SELECT pg_backend_pid() pid");
          await hooks.begin?.(pid);
          const wrapped = new Proxy(tx, {
            get(t, key) {
              if (!["$queryRawUnsafe", "$executeRawUnsafe"].includes(key))
                return t[key];
              return async (sql, ...args) => {
                await hooks.before?.(sql, pid);
                const value = await t[key](sql, ...args);
                await hooks.after?.(sql, pid, value);
                return value;
              };
            },
          });
          const value = await fn(wrapped);
          await hooks.beforeCommit?.(pid, value);
          return value;
        }, options);
        await hooks.committed?.(pid, result);
        return result;
      };
    },
  });
}

export function gate() {
  const entered = Promise.withResolvers(),
    exit = Promise.withResolvers();
  return {
    hold: async (value) => {
      entered.resolve(value);
      await exit.promise;
    },
    release: () => exit.resolve(),
    async wait(task) {
      return await Promise.race([
        entered.promise,
        task.then(() => {
          throw Error("missed gate");
        }),
      ]);
    },
  };
}

export async function blocked(observer, owner) {
  const until = Date.now() + 4000;
  do {
    const { rows } = await observer.query(
      "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))",
      [owner],
    );
    if (rows.length) {
      assert.notEqual(rows[0].pid, owner);
      return rows[0].pid;
    }
    await delay(10);
  } while (Date.now() < until);
  throw Error("No observed lock waiter");
}
