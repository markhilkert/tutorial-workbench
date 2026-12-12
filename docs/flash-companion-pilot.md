# Companion cards

Courses can offer optional companion cards for a completed section. Use the `manual` trigger for a learner's self-reported progress, such as finishing a downloaded project. Use the `check` trigger for an exercise that the reader has verified. Visiting a page, revealing a solution, restoring a backup, or downloading a checkpoint earns nothing by itself.

The integration retains the `flashMeOrigin` setting, `FLASH_ME_*` environment variables, `--flash-companions` flag, wire formats, and course, deck, and card IDs for compatibility. Existing settings and study history need no aliases or migration.

## Offer an offline download

Install the local `tutorial-workbench@0.11.0` tarball and follow [Start a course](../README.md#start-a-course). Add a synthetic catalog as `my-course/companions.json`, next to `course.json`.

```json
{
  "version": 1,
  "course_id": "my-course",
  "deck": "Reader basics",
  "sections": [
    {
      "chapter_id": "getting-started",
      "section_id": "welcome",
      "trigger": "manual",
      "cards": [
        {
          "id": "stable-links",
          "front": "Which part of a lesson can be renamed without changing its saved link?",
          "back": "Its title. The link uses the chapter and block IDs."
        }
      ]
    }
  ]
}
```

Validate the course and create a standalone reader from the consumer install root.

```sh
./node_modules/.bin/tutorial validate my-course
./node_modules/.bin/tutorial build my-course portable --standalone
```

Open `portable/index.html` and confirm completion to download the card group. For a block with a Check, use `"trigger": "check"`. Editing the source hides that action until the learner passes a new Check. Cards already imported or delivered keep their study history. Import the file in MiniFlash using its deck import flow. Groups from this course share the deck ID `offline-my-course`. Reimporting unchanged IDs retains existing reviews. Manual imports and managed decks have separate histories.

Default hosted and standalone builds make no requests to MiniFlash. Card text is included in the reader, so only use material suitable for its audience. Completion controls are study aids, not access controls.

## Authoring rules

- Use a regular UTF-8 `companions.json` file up to 1 MiB. The sections list and each cards list must be nonempty. Every card needs nonblank Markdown text on both sides. An optional boolean `archived` changes its availability.
- Match `course_id` exactly. Each section refers to one existing block by its block ID within the named chapter. Use each block once. Give each card a unique ID within the course. Use 1–64 lowercase letters, digits, or hyphens, starting with a letter or digit. Avoid `constructor` and `prototype`.
- Keep IDs stable. To replace a question, keep the old ID and original text with `"archived": true`, then add the replacement under a new ID. Rebuild and refresh the course catalog together. Deliver the group again to apply additions or archive changes. Omission alone does not delete stored cards.

## Enable hosted delivery

Build a separate hosted edition and include the optional flag. When using custom modules, pass the registry before the flag.

```sh
./node_modules/.bin/tutorial build my-course reader --flash-companions
```

Serve the generated reader under a path matching the course ID. Keep the authored `companions.json` outside that public web root. On the MiniFlash Node host, set `FLASH_ME_TUTORIAL_CATALOG_DIR` to the catalog directory and `FLASH_ME_TUTORIAL_ORIGIN` to the exact reader origin. The host also uses its existing study directory and login configuration.

Serve this configuration at `/my-course/flash-companions.json`, next to the reader. Replace the example origin with the exact MiniFlash origin. Keep the file out of source control and distributed archives.

```json
{ "flashMeOrigin": "https://cards.example.test" }
```

Use two HTTP loopback origins for a local integration check or two HTTPS origins that you control. Include non-default ports. Omit paths and trailing slashes. The `--flash-companions` flag cannot be combined with `--standalone`. The hosted reader includes section metadata and sends only `course_id` and `section_id` to MiniFlash. Source, guesses, and answers stay out of the request.

Completing a group opens access to the course deck. Repeating delivery preserves grades. If a request is interrupted, return to the same section in the same browser and select **Retry companion cards**. Keep site storage enabled for recovery across reloads. A failed delivery never changes a Check verdict. Resolve invalid configuration, a catalog mismatch, or an existing manual deck with the same ID before retrying.

The Pagecraft example retains its built-in card download with origin configuration alone. Existing readers built before this integration do not include it. Rebuild with a current package to opt in. Course adoption, hosting, and server startup are separate from packing the framework.

## Optional integration checks

The source checkout has two optional real-service browser checks. They use temporary study data and synthetic course content. Set `FLASH_ME_COMPANION_TEST_CHECKOUT` to an isolated compatible MiniFlash checkout with locked dependencies and `FLASH_ME_COMPANION_TEST_NODE` to its Node executable. Then run the full browser gate with the `flash-companions` project selected. Ordinary fast and full verification does not require MiniFlash to be installed or running when those variables are absent.
