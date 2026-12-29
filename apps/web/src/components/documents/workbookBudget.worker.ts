import { checkWorkbook } from "./workbookBudget.logic";

self.onmessage = async ({ data }: MessageEvent<Blob>) => {
  try {
    self.postMessage(await checkWorkbook(await data.arrayBuffer()));
  } catch {
    self.postMessage("invalid");
  }
};
