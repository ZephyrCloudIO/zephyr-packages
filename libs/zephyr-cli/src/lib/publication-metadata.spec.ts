import { afterEach, describe, expect, it } from '@rstest/core';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadPublicationMetadata,
  parsePublicationMetadata,
} from './publication-metadata';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

const multiContainerSidecar = {
  mfConfigs: [
    {
      name: 'host',
      filename: 'host/remoteEntry.js',
      exposes: { './App': './src/App.tsx' },
    },
    {
      name: 'checkout',
      filename: 'checkout/remoteEntry.js',
      exposes: { './Cart': './src/Cart.tsx' },
    },
  ],
  federation: [
    {
      name: 'host',
      remote: 'host/remoteEntry.js',
      mf_manifest: 'host/mf-manifest.json',
    },
    {
      name: 'checkout',
      remote: 'checkout/remoteEntry.js',
    },
  ],
};

describe('publication metadata sidecars', () => {
  it('retains every container and does not choose a legacy first config', () => {
    const metadata = parsePublicationMetadata(multiContainerSidecar);

    expect(metadata.mfConfigs).toEqual(multiContainerSidecar.mfConfigs);
    expect(metadata.federation).toEqual(multiContainerSidecar.federation);
    expect(metadata.mfConfig).toBeUndefined();
  });

  it('derives the legacy field only for one unambiguous config', () => {
    const metadata = parsePublicationMetadata({
      mfConfigs: [multiContainerSidecar.mfConfigs[0]],
    });

    expect(metadata.mfConfig).toMatchObject({
      name: 'host',
      filename: 'host/remoteEntry.js',
    });
  });

  it('accepts a sidecar with only some of the metadata fields', () => {
    expect(
      parsePublicationMetadata({ federation: multiContainerSidecar.federation })
    ).toEqual({ federation: multiContainerSidecar.federation });
    expect(
      parsePublicationMetadata({
        mfConfig: { name: 'other', filename: 'other/remoteEntry.js' },
        mfConfigs: multiContainerSidecar.mfConfigs,
      }).mfConfig
    ).toEqual({ name: 'other', filename: 'other/remoteEntry.js' });
  });

  it('rejects unsupported top-level metadata fields instead of silently dropping them', () => {
    expect(() =>
      parsePublicationMetadata({ ...multiContainerSidecar, firstConfig: 0 })
    ).toThrow('unsupported field');
  });

  it('rejects two containers with the same name', () => {
    expect(() =>
      parsePublicationMetadata({
        mfConfigs: [
          multiContainerSidecar.mfConfigs[0],
          { ...multiContainerSidecar.mfConfigs[1], name: 'host' },
        ],
      })
    ).toThrow('more than one container named "host"');
  });

  it('publishes without metadata when no sidecar is given', async () => {
    await expect(
      loadPublicationMetadata({ cwd: process.cwd() })
    ).resolves.toBeUndefined();
  });

  it('loads JSON sidecars relative to the CLI working directory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'zephyr-cli-sidecar-'));
    temporaryDirectories.push(directory);
    const metadataPath = 'publication.json';
    await writeFile(join(directory, metadataPath), JSON.stringify(multiContainerSidecar));

    await expect(
      loadPublicationMetadata({ metadataPath, cwd: directory })
    ).resolves.toMatchObject({
      mfConfigs: multiContainerSidecar.mfConfigs,
      federation: multiContainerSidecar.federation,
    });
  });

  it('rejects invalid JSON sidecars before an upload can start', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'zephyr-cli-sidecar-'));
    temporaryDirectories.push(directory);
    const metadataPath = 'broken.json';
    await writeFile(join(directory, metadataPath), '{not-json');

    await expect(
      loadPublicationMetadata({ metadataPath, cwd: directory })
    ).rejects.toThrow('could not parse JSON');
  });
});
