# Releasing

`@cabby/web` is not published to the npm registry. A release is a git tag plus a GitHub release
with three files attached: the package (`cabby-web-<version>.tgz`) and the single-file builds
(`cabby-web.min.js` and `cabby-web-turbo.min.js`). The steps for version 0.1.0:

1. Set the version in `package.json` (`npm version 0.1.0 --no-git-tag-version`) and date its
   section in `CHANGELOG.md`; commit both.
2. Build and test from a clean install (`npm ci` runs the build through `prepare`):

   ```sh
   npm ci
   npm run typecheck
   npm test
   CABBY_BIN=/path/to/cabby npm run test:integration
   npm run size
   ```

3. Pack and check what goes in (`npm pack` builds `dist/` first):

   ```sh
   npm pack
   tar -tzf cabby-web-0.1.0.tgz
   ```

4. Tag and push:

   ```sh
   git tag -a v0.1.0 -m "0.1.0"
   git push origin main v0.1.0
   ```

5. Create the GitHub release with the three files, using the changelog section as the notes:

   ```sh
   awk '/^## 0.1.0/{f=1;next} /^## /{f=0} f' CHANGELOG.md > release-notes.md
   gh release create v0.1.0 cabby-web-0.1.0.tgz dist/cabby-web.min.js dist/cabby-web-turbo.min.js \
     --title "0.1.0" --notes-file release-notes.md
   rm release-notes.md
   ```

6. Update the copies of `cabby-web.min.js` and `cabby-web-turbo.min.js` in cabby-rails (see its
   README).

Users then install with either line:

```sh
npm install github:cabbyhq/cabby-web#v0.1.0
npm install https://github.com/cabbyhq/cabby-web/releases/download/v0.1.0/cabby-web-0.1.0.tgz
```

The `.tgz` is not committed (`.gitignore`); it is rebuilt by `npm pack` for each release.
