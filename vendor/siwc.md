# Sign in with ChatGPT

Q3 extends the Q2 distribution with optional reasoning effort and advertised model levels. Run `node vendor/build-siwc-q3.mjs` from the project root after producing Q2. Refresh the local tarball lock integrity after rebuilding. Run `node --test tests/reasoning.test.ts` to verify the outgoing body using mocked transport. OAuth and storage remain unchanged.

The local server uses the OpenAI [Sign in with ChatGPT DevKit](https://github.com/openai/sign-in-with-chatgpt-devkit/tree/0a36fefeb913055c8c7a1a29b63d82b96b2e841a) at revision `0a36fefeb913055c8c7a1a29b63d82b96b2e841a`. Its local SDK is a private workspace package. The tracked tarball provides reproducible npm installation without a global SDK checkout.

The SDK is for noncommercial use. The bundled distribution contains the DevKit license, third-party notices and dependency inventory under `dist/`. The Q2 distribution adds the Chinese completion page in `siwc-callback.patch` and optional image input for the final user message in `siwc-images.patch`, distributed under the same license. OAuth checks and token handling are unchanged. Review licensing before redistribution or commercial use.

To rebuild in a separate DevKit checkout at the revision above, apply both patches from this directory with `git apply`, then run the following from the DevKit root.

```sh
npm ci --ignore-scripts --workspace @siwc/local --include-workspace-root
npm run build -w @siwc/local
npm pack ./packages/local --ignore-scripts
```

Use a new Q suffix for the archive when updating, install the local tarball in Q and verify the lockfile, license files, callback and account flow before committing. Keep credentials and data out of the archive.
