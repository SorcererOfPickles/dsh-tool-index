import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

describe('dsh-tool-index Web Client Module (`lib/client.js`)', () => {
  it('registers `dsh-tool-index` factory cleanly and mounts `tool-index` in `settings.section` with zero forbidden imports', () => {
    const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

    // Ensure zero forbidden `@deepseek-ai/dsh-client-ui-primitives` imports (`practices.md` Rule)
    assert.ok(
      !code.includes('dsh-client-ui-primitives'),
      'Client bundle must not import internal @deepseek-ai/dsh-client-ui-primitives',
    )

    let loadedModule = null
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(entry) {
            loadedModule = entry
          },
        },
      },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
      console,
    }
    vm.runInNewContext(code, sandbox, { filename: 'lib/client.js' })

    assert.ok(loadedModule, 'window.__ModuleLoader__.load should be called')
    assert.equal(loadedModule.id, 'dsh-tool-index')
    assert.equal(typeof loadedModule.factory, 'function')

    // Materialize factory with a mock `react`
    const mockReact = {
      Component: class Component {
        constructor(props) {
          this.props = props
        }
      },
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useCallback: (fn) => fn,
    }

    const plugin = loadedModule.factory((modName) => {
      if (modName === 'react') return mockReact
      throw new Error(`Unexpected require("${modName}") in client factory`)
    })

    assert.deepEqual([...plugin.inject], ['slots', 'locale'])
    assert.equal(typeof plugin.apply, 'function')

    // Verify slot registration & locale registration + clean teardown
    const registrations = []
    const effects = []
    let registeredDict = null

    const mockClientCtx = {
      locale: {
        bind: () => (key) => DICT_FALLBACK[key] ?? key,
        register(ns, dicts) {
          registeredDict = { ns, dicts }
          return () => {
            registeredDict = null
          }
        },
      },
      slots: {
        inject(slotName, fn) {
          assert.equal(slotName, 'settings.section')
          return fn()
        },
        register(opts, component) {
          registrations.push({ opts, component })
          return () => {
            registrations.pop()
          }
        },
      },
      effect(fn) {
        const undo = fn()
        if (typeof undo === 'function') effects.push(undo)
        return undo
      },
    }
    const DICT_FALLBACK = { nav: '工具索引' }

    plugin.apply(mockClientCtx)

    assert.ok(registeredDict)
    assert.equal(registeredDict.ns, 'settings.dshToolIndex')
    assert.ok(registeredDict.dicts.en && registeredDict.dicts.zh)
    assert.equal(registrations.length, 1)
    assert.equal(registrations[0].opts.name, 'settings.section')
    assert.equal(registrations[0].opts.id, 'tool-index')
    assert.equal(registrations[0].opts.label(), '工具索引')

    // Verify component tree renders loading state without throwing
    const injectedProps = registrations[0].opts.inject()
    const vnode = registrations[0].component(injectedProps)
    assert.ok(vnode)

    // Verify clean disposal
    for (const undo of effects) undo()
    assert.equal(registeredDict, null)
  })
})
