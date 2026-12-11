import { TxtToEpubConverter } from '../utils/txt';
import {
  TxtConverterWorkerRequest,
  TxtConverterWorkerResponse,
} from '../utils/txt-worker-protocol';

const workerContext: DedicatedWorkerGlobalScope = self as unknown as DedicatedWorkerGlobalScope;

workerContext.onmessage = async (event: MessageEvent<TxtConverterWorkerRequest>) => {
  if (event.data.type !== 'convert') return;

  const { file, author, language, prefetchText } = event.data.payload;

  try {
    const converter = new TxtToEpubConverter();
    const { file: epubFile, ...metadata } = await converter.convert({ file, author, language, prefetchText,
      onProgress: (payload) => workerContext.postMessage({ type: 'progress', payload } satisfies TxtConverterWorkerResponse),
    });
    const epubBuffer = await epubFile.arrayBuffer();
    const response: TxtConverterWorkerResponse = {
      type: 'success',
      payload: { epubBuffer, name: epubFile.name, ...metadata },
    };
    workerContext.postMessage(response, [epubBuffer]);
  } catch (error) {
    const response: TxtConverterWorkerResponse = {
      type: 'error',
      payload: {
        message: error instanceof Error ? error.message : String(error),
      },
    };
    workerContext.postMessage(response);
  }
};
