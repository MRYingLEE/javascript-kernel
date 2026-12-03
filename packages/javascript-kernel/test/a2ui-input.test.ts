import {
  A2uiInputError,
  createA2uiInputRequest,
  decodeA2uiInputReply
} from '../src/a2ui_input';

describe('A2UI input error reasons', () => {
  function captureError(action: () => unknown): A2uiInputError {
    try {
      action();
    } catch (error) {
      if (error instanceof A2uiInputError) {
        return error;
      }
      throw error;
    }
    throw new Error('Expected the codec to throw');
  }

  it('labels invalid requests and oversized requests', () => {
    expect(captureError(() => createA2uiInputRequest([]))).toMatchObject({
      reason: 'invalid_request'
    });

    expect(
      captureError(() =>
        createA2uiInputRequest([
          {
            version: '1.0',
            createSurface: {
              surfaceId: 'form',
              dataModel: { value: 'x'.repeat(262144) }
            }
          }
        ])
      )
    ).toMatchObject({ reason: 'request_too_large' });
  });

  it('labels invalid replies and preserves frontend error codes', () => {
    expect(captureError(() => decodeA2uiInputReply('{}', ['submit']))).toMatchObject({
      reason: 'invalid_reply'
    });

    expect(
      captureError(() =>
        decodeA2uiInputReply(
          '{"status":"error","code":"render_failed"}',
          ['submit']
        )
      )
    ).toMatchObject({
      reason: 'frontend_error',
      code: 'render_failed'
    });
  });
});
