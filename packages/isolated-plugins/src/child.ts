import variant from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import { MAX_BYTES, type Request } from "./transport";

// Only this trusted runner executes in Node. The VM has no module loader,
// host functions, Node objects, environment, filesystem or networking.
async function createRunner() {
  const module = await newQuickJSWASMModuleFromVariant(variant);
  const vm = module.newContext();
  vm.runtime.setMemoryLimit(16 * 1024 * 1024);
  vm.runtime.setMaxStackSize(512 * 1024);
  const dispatch = vm.evalCode(`(async (json) => {
    const request = JSON.parse(json);
    if (request.type === "activate") {
      const tools = new Map();
      const plugin = (0, eval)("(" + request.code + "\\n)");
      await plugin.activate({
        pluginId: request.pluginId,
        tools: {
          register({ id, execute }) {
            if (tools.has(id) || typeof execute !== "function") throw Error("Invalid tool");
            tools.set(id, execute);
          }
        }
      });
      globalThis.execute = (id, input, context) => tools.get(id)(input, context);
      return JSON.stringify([...tools.keys()]);
    }
    const output = await globalThis.execute(
      request.toolId, request.input, { toolCallId: request.toolCallId }
    );
    return JSON.stringify(output);
  })`).unwrap();

  return async ({ id, request }: { id: number; request: Request }) => {
    using argument = vm.newString(JSON.stringify(request));
    using value = vm.callFunction(dispatch, vm.undefined, argument).unwrap();
    const completion = vm.resolvePromise(value);
    vm.runtime.executePendingJobs().unwrap();
    using output = (await completion).unwrap();
    if (vm.typeof(output) !== "string") throw new Error("Expected JSON output");
    const json = vm.getString(output);
    if (Buffer.byteLength(json) > MAX_BYTES) throw new Error("Response too large");
    process.send!({ id, json });
  };
}

const ready = createRunner();
process.once("disconnect", () => process.exit(0));
process.on("message", (message: { id: number; request: Request }) => {
  // Never forward guest exceptions, which could contain tool arguments.
  void ready.then((run) => run(message)).catch(() => process.exit(1));
});
