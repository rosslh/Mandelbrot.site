import { signal } from "@preact/signals";
import { saveAs } from "file-saver";
import { canShareFiles } from "./device";

/** Finished files waiting for the user to share or download them (see
 * FileReadyModal). */
export const readyFiles = signal<File[]>([]);

/** Hands a finished file to the user. Desktops download it. Touch devices with
 * a share sheet offer that too, as it is the way into a phone's photo library.
 * The sheet only opens in response to a tap, and the tap that started the
 * export is long past by now, so the file waits in a dialog. */
export function deliverFile(blob: Blob, name: string) {
  const file = new File([blob], name, { type: blob.type });
  if (canShareFiles([file])) {
    readyFiles.value = [...readyFiles.value, file];
  } else {
    saveAs(blob, name);
  }
}
