import { Plugin } from "@opencode/plugin"
import { readConfig } from "./config.js"
import { emptyRequest, SudoRpc, type SudoRequest, type SudoStatus } from "./rpc.js"
import { createRuntime } from "./runtime.js"
import { createSudoService } from "./service.js"

interface Shared {
  refs: number
  readonly runtime: Awaited<ReturnType<typeof createRuntime>>
  readonly service: ReturnType<typeof createSudoService>
}

const SHARED_KEY = Symbol.for("opencode-sudo.shared.v2")

function createHandlers(service: ReturnType<typeof createSudoService>) {
  const touch = () => {
    service.markTui()
  }

  return {
    hello: async () => {
      touch()
      return { ok: true }
    },
    pending: async () => {
      touch()
      return { request: (service.pendingRequest() ?? emptyRequest()) as SudoRequest }
    },
    unlock: async (
      input: unknown,
      call: { readonly signal: AbortSignal },
    ) => {
      touch()
      return await service.unlock(input, call.signal)
    },
    cancel: async (input: unknown) => {
      touch()
      return await service.cancel(input)
    },
    lock: async () => {
      touch()
      return await service.lock()
    },
    status: async (): Promise<SudoStatus> => {
      touch()
      return service.status() as SudoStatus
    },
    setPolicy: async (input: unknown) => {
      touch()
      return await service.setPolicy(input)
    },
  }
}

async function getShared(options: ReturnType<typeof readConfig>): Promise<Shared> {
  const store = globalThis as unknown as Record<PropertyKey, unknown>
  const existing = store[SHARED_KEY] as Shared | undefined
  if (existing?.service && existing.runtime) {
    existing.refs += 1
    existing.service.configure(options)
    return existing
  }
  if (existing) delete store[SHARED_KEY]

  let service: ReturnType<typeof createSudoService> | undefined
  const runtime = await createRuntime({
    onRequest: (request, signal) =>
      service
        ? service.handleAskpass(request, signal)
        : Promise.resolve({ ok: false, error: "plugin starting" }),
  })

  service = createSudoService(options, { runtime })
  const shared: Shared = { refs: 1, runtime, service }
  store[SHARED_KEY] = shared
  return shared
}

async function releaseShared(shared: Shared) {
  shared.refs -= 1
  if (shared.refs > 0) return

  const store = globalThis as unknown as Record<PropertyKey, unknown>
  if (store[SHARED_KEY] === shared) delete store[SHARED_KEY]

  shared.service.dispose()
  await shared.runtime.close()
}

export default Plugin.define({
  id: "opencode-sudo",
  async setup(ctx) {
    const options = readConfig(ctx.options)
    const shared = await getShared(options)
    const { runtime, service } = shared
    const disposers: Array<() => Promise<void>> = []

    try {
      const registration = await ctx.rpc.register(SudoRpc, createHandlers(service))
      disposers.push(async () => {
        await registration.dispose()
      })

      const removeNeed = service.onNeed((request: SudoRequest) => {
        try {
          void registration.events.emit("need", { request }).catch(() => {})
        } catch {
          // the location may be shutting down
        }
      })
      disposers.push(async () => {
        removeNeed()
      })

      console.error(
        `[opencode-sudo] setup location=${ctx.location.directory} runtime=${runtime.dir} refs=${shared.refs}`,
      )

      const shell = await ctx.shell.hook("create.before", (event) => {
        service.prepareShell(event)
      })
      disposers.push(async () => {
        await shell.dispose()
      })

      const permission = await ctx.permission.hook("evaluate", (event) => {
        service.evaluatePermission(event)
      })
      disposers.push(async () => {
        await permission.dispose()
      })

      const tool = await ctx.tool.hook("execute.after", (event) => {
        service.handleToolAfter(event)
      })
      disposers.push(async () => {
        await tool.dispose()
      })

      const prompt = await ctx.session.hook("prompt", (event) => {
        event.prompt.text = service.redactPromptText(event.prompt.text)
      })
      disposers.push(async () => {
        await prompt.dispose()
      })

      const context = await ctx.session.hook("context", (event) => {
        service.applyContextHint(event)
      })
      disposers.push(async () => {
        await context.dispose()
      })

      return async () => {
        await Promise.allSettled(disposers.map((dispose) => dispose()))
        await releaseShared(shared)
      }
    } catch (error) {
      await Promise.allSettled(disposers.map((dispose) => dispose()))
      await releaseShared(shared)
      throw error
    }
  },
})
