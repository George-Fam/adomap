import { Toast, Toaster, ToastTitle, useId, useToastController } from '@fluentui/react-components';
import { useEffect } from 'react';
import { setToastSink } from '../shared/toast';

/** The page's one `Toaster`, bottom end, behind `notify` (`shared/toast.ts`). */
export function ShellToaster() {
  const id = useId('toaster');
  const { dispatchToast } = useToastController(id);
  useEffect(() => {
    setToastSink((text, intent) =>
      dispatchToast(
        <Toast>
          <ToastTitle>{text}</ToastTitle>
        </Toast>,
        { intent, timeout: 3000 },
      ),
    );
    return () => setToastSink(null);
  }, [dispatchToast]);
  return <Toaster toasterId={id} position="bottom-end" />;
}
