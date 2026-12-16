import { Button, useToastContext } from '@librechat/client';
import { useCbioportalToken } from '~/hooks/MCP/useCbioportalToken';
import { useAuthContext } from '~/hooks/AuthContext';
import { useLocalize } from '~/hooks';

/** Asks the user to connect cBioPortal when the MCP servers need a fresh portal token. */
export default function CbioportalConnect() {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const { attention, connect, connecting } = useCbioportalToken();

  if (!attention) {
    return null;
  }

  return (
    <div className="mb-2 flex w-full justify-center px-4">
      <div
        className="border-border-light bg-surface-secondary text-text-secondary inline-flex max-w-full items-center gap-3 rounded-full border px-4 py-2 text-sm"
        role="status"
      >
        {attention.kind === 'mismatch' ? (
          <span>
            {localize('com_ui_cbioportal_user_mismatch', {
              0: attention.portalUser,
              1: user?.username ?? '',
            })}
          </span>
        ) : (
          <>
            <span>{localize('com_ui_cbioportal_connect_prompt')}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={connecting === attention.path}
              onClick={() => {
                if (!connect(attention.path)) {
                  showToast({
                    message: localize('com_ui_cbioportal_popup_blocked'),
                    status: 'warning',
                  });
                }
              }}
            >
              {connecting === attention.path
                ? localize('com_ui_cbioportal_connecting')
                : localize('com_ui_cbioportal_connect')}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
