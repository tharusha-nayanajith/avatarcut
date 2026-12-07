# AWS Lambda Rendering

Local rendering is the default. When `render.engine` is set to `lambda`, AvatarCut uploads the timeline's media assets to S3, renders the same `video` Remotion composition on AWS Lambda, and downloads the finished MP4 to `render/<slug>-<aspect>.mp4`. It shares the local render's quality settings and TypeScript webpack resolver.

All S3 and Lambda resources are scoped to `ap-southeast-2`. Settings reject other regions, and rendering rejects any site URL outside the configured regional bucket.

## Credentials

AvatarCut requires a **named AWS profile** (never `default`) and passes it to Remotion via `REMOTION_AWS_PROFILE`. It never copies AWS keys or session tokens into `settings.json`.

An `aws login` session lasts up to 12 hours. Before a run that ends in a Lambda render, AvatarCut checks credentials with STS and stops immediately if the session has expired, avoiding wasted work on earlier pipeline stages.

```bash
aws login --profile <your-profile>
npm run avatarcut -- settings set render.lambda.profile <your-profile>
```

`REMOTION_AWS_PROFILE` overrides `render.lambda.profile`, and `AWS_PROFILE` is accepted when neither is set. `AVATARCUT_RENDER_ENGINE` overrides `render.engine`.

## Setup and First Render

The following commands create AWS resources and run a Lambda render (standard AWS charges apply):

```bash
npm run avatarcut -- settings set render.lambda.profile <your-profile>
npm run avatarcut -- settings set render.lambda.concurrency 8
npm run avatarcut -- lambda setup --yes
npm run avatarcut -- lambda status
npm run avatarcut -- settings set render.engine lambda
npm run avatarcut -- run PROJECT_ID --from render --to render
```

`lambda setup` prints its resource summary before checking `--yes`. Without `--yes`, it exits without modifying AWS.

Setup gets or creates the Remotion S3 bucket, deploys a 3008 MB Lambda function with 2048 MB ephemeral disk and a 240-second timeout, creates its CloudWatch log group, and deploys the `avatarcut` site bundle. Saved resource names (`bucketName`, `functionName`, `serveUrl`) are persisted incrementally after each step so partial setups can be resumed or cleaned up.

Your AWS account must have the IAM roles/policies required by [Remotion's AWS setup](https://www.remotion.dev/docs/lambda/setup) (reference policy templates are included under `aws/`).

Use `settings show` and `settings set` to configure `render.lambda.memorySizeInMb`, `diskSizeInMb`, `timeoutInSeconds`, `siteName`, `framesPerLambda`, `concurrency`, or `keepOutput` (set either `framesPerLambda` or `concurrency`, not both).

## Media Pre-Upload, Access, and Cleanup

Only files referenced by the timeline are uploaded, stored under `projects/<projectId>/` (including shared `_assets/roomtone.mp3`). AvatarCut computes size and SHA-256 metadata for every file and skips unchanged objects—combined with background pre-uploading during sourcing, most assets are already on S3 before rendering starts.

Uploaded media objects use `public-read` ACLs so the Remotion composition can resolve relative asset paths against a single regional bucket base URL, while render outputs remain private. Account-level S3 Block Public Access or disabled bucket ACLs will reject this; AvatarCut reports the error and never relaxes account protections.

Remotion automatically spills oversized input props to private S3 storage in the configured regional bucket via `forceBucketName`.

After a successful download, AvatarCut deletes the temporary S3 render output (`deleteRender`). Set `render.lambda.keepOutput` to `true` to retain a private S3 copy. Active/failed render IDs are tracked in `workspace/lambda-renders.json` so `lambda fetch` can resume downloads and `lambda teardown` can clean up safely.

To remove a project's cached media uploads after rendering:

```bash
aws s3 rm "s3://<BUCKET_NAME>/projects/<PROJECT_ID>/" --recursive \
  --profile <your-profile> --region ap-southeast-2
```

## Cost, Progress, and Concurrency

Before uploading, the budget guard checks an allowance of $0.25 per output minute at 2048 MB (scaled by function memory, $0.05 minimum). Remotion's `costs.accruedSoFar` is logged incrementally under `aws/lambda` (`estimated: false`). See [Remotion's cost guide](https://www.remotion.dev/docs/lambda/cost) for details on compute, S3, and transfer pricing.

Progress is polled every ~2 seconds. Pressing `Ctrl+C` sends a cancellation request through Remotion.

New AWS accounts may start with a low concurrent Lambda execution quota (e.g., 10). Check **AWS Service Quotas → AWS Lambda → Concurrent executions** in `ap-southeast-2` and set a matching concurrency limit:

```bash
npm run avatarcut -- settings set render.lambda.concurrency 8
```

## Teardown

Stop any active renders first. Teardown requires explicit confirmation:

```bash
npm run avatarcut -- lambda teardown --yes
npm run avatarcut -- settings set render.engine local
```

This deletes tracked render outputs, all `projects/` media uploads in the bucket, the deployed site, and the Lambda function, while leaving the S3 bucket, IAM roles, and other sites untouched.
