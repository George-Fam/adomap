import { describe, expect, it } from 'vitest';
import { connectHost, SERVICE } from './sdk';
import { fakeSdk, PROJECT_ID, USER_ID } from './testing';

describe('connectHost', () => {
  it('initialises, waits for ready, reads the context, then reports loaded before any token use', async () => {
    const { sdk, calls } = fakeSdk();
    const ctx = await connectHost(sdk);
    expect(calls).toEqual([
      'init:{"loaded":false,"applyTheme":true}',
      'ready',
      'getWebContext',
      `getService:${SERVICE.location}`,
      'getResourceAreaLocation',
      'notifyLoadSucceeded',
    ]);
    expect(ctx).toEqual({
      projectId: PROJECT_ID,
      projectName: 'Demo Project',
      collectionUrl: 'https://tfs.example.com/tfs/Default%20Collection/',
      userName: 'Test User',
      userId: USER_ID,
      extensionId: 'example-publisher.adomap',
    });
  });
});
