/**
 * Importer page entry point. Wires real browser APIs into the testable UI
 * module. The vendored JSZip global is loaded by a local classic script before
 * this module runs; no remote code is ever loaded.
 */
import { PORT_NAME } from '../utils/constants.js';
import { validateFileSelection } from './zip-importer.js';
import { parseExportZip } from './zip-importer.js';
import { initImporterPage } from './import-ui.js';

initImporterPage({
  document,
  window,
  connectPort: () => chrome.runtime.connect({ name: PORT_NAME }),
  parseZip: (buffer, options) => parseExportZip(buffer, options),
  JSZip: globalThis.JSZip,
  validateFileSelection,
  closeTab: () => window.close()
});
