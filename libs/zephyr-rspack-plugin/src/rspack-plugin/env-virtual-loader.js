// Lightweight loader to rewrite ZE_PUBLIC_* env reads to a virtual module import
// CommonJS to be consumable by Rspack

const { rewriteEnvReadsToVirtualModule } = require('zephyr-agent');

const MANIFEST_IMPORT = 'import __ZE_MANIFEST__ ';

module.exports = function envVirtualLoader(source, map, meta) {
  const options = this && typeof this.getOptions === 'function' ? this.getOptions() : {};
  const original = String(source);
  let code = original;

  if (typeof rewriteEnvReadsToVirtualModule === 'function') {
    try {
      const res = rewriteEnvReadsToVirtualModule(original, options && options.specifier);
      if (res && typeof res.code === 'string') {
        code = res.code;
      }
    } catch (_e) {
      // fallthrough; keep the original source if rewrite fails
    }
  }

  // Returning only the code would drop the source map of the loaders that ran before.
  // The rewrite can add its import as a new first line, which moves every mapping down.
  const addsImportLine =
    code.startsWith(MANIFEST_IMPORT) && !original.startsWith(MANIFEST_IMPORT);
  const outputMap =
    map && addsImportLine ? { ...map, mappings: `;${map.mappings}` } : map;

  this.callback(null, code, outputMap, meta);
};
