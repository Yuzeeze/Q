export interface StudioSessionToken {
  readonly courseKey: string;
  readonly generation: number;
}

export type StudioSwitchResult = 'switched' | 'unchanged' | 'resumed' | 'superseded';

interface StudioSwitchHandlers {
  flush: (courseKey: string) => Promise<void>;
  abort: () => void;
}

/**
 * Owns course identity and stream validity for one mounted StudyStudio.
 * A pending switch retires the current token immediately, while the course key
 * changes only after its final save has reached disk.
 */
export function createStudioSession(initialCourseKey: string) {
  let generation = 0;
  let operation = 0;
  let current: StudioSessionToken = { courseKey: initialCourseKey, generation };
  let switching = false;
  let disposed = false;

  const replaceCurrent = (courseKey: string) => {
    current = { courseKey, generation: ++generation };
  };

  return {
    get courseKey() {
      return current.courseKey;
    },

    capture(): StudioSessionToken {
      return current;
    },

    accepts(token: StudioSessionToken): boolean {
      return !disposed && !switching && token === current;
    },

    async switchTo(courseKey: string, handlers: StudioSwitchHandlers): Promise<StudioSwitchResult> {
      if (disposed) return 'superseded';
      const request = ++operation;

      if (courseKey === current.courseKey) {
        const resumed = switching;
        if (resumed) replaceCurrent(courseKey);
        switching = false;
        handlers.abort();
        return resumed ? 'resumed' : 'unchanged';
      }

      const previous = current;
      switching = true;
      try {
        await handlers.flush(previous.courseKey);
      } catch (error) {
        if (disposed || request !== operation) return 'superseded';
        // Stay on the old course, but do not revive closures retired at switch start.
        replaceCurrent(previous.courseKey);
        switching = false;
        handlers.abort();
        throw error;
      }

      if (disposed || request !== operation) return 'superseded';
      replaceCurrent(courseKey);
      switching = false;
      // Identity change and abort are synchronous: no old continuation can run between them.
      handlers.abort();
      return 'switched';
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      operation++;
      switching = false;
      replaceCurrent(current.courseKey);
    },

    // Effect setup calls this after a React StrictMode replay cleanup. No-op otherwise.
    revive() {
      if (!disposed) return;
      disposed = false;
      operation++;
      switching = false;
      replaceCurrent(current.courseKey);
    },
  };
}

export type StudioSession = ReturnType<typeof createStudioSession>;
