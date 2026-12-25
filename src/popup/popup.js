/**
 * Popup entry point. Wires the real chrome API into the testable popup UI.
 */
import { initPopup } from './popup-ui.js';

initPopup(document, chrome);
