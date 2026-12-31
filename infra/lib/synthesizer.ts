import {
  CliCredentialsStackSynthesizer,
  type FileAssetLocation,
  type FileAssetSource,
} from 'aws-cdk-lib';

/** Marks the asset that belongs under binaries/. */
export const BINARY_ASSET_NAME = 'application-binary';

/**
 * CDK writes every asset to one folder, and its `bucketPrefix` option applies
 * to all of them. This puts the app binary under binaries/ and everything else,
 * such as CloudFormation templates, under templates/. The GitHub role may only
 * delete from binaries/.
 *
 * The rest of the key is still CDK's own content hash.
 */
export class AppSynthesizer extends CliCredentialsStackSynthesizer {
  override addFileAsset(asset: FileAssetSource): FileAssetLocation {
    const folder = asset.displayName === BINARY_ASSET_NAME ? 'binaries' : 'templates';
    return super.addFileAsset({ ...asset, sourceHash: `${folder}/${asset.sourceHash}` });
  }
}
