// Stands in for posthog-js under instrumentation-client.ts: keeps the options
// of `init` and each switch of the recorder.
type Options = { before_send(event: unknown): unknown; loaded(client: unknown): void };

const client = {
  __loaded: false,
  options: null as Options | null,
  recorder: [] as string[],
  init(_key: string, options: Options): void {
    client.options = options;
    client.__loaded = true;
  },
  startSessionRecording: () => void client.recorder.push('start'),
  stopSessionRecording: () => void client.recorder.push('stop'),
};

export default client;
