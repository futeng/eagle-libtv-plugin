// A notification is best effort and must never hold up an import or trigger a retry.
export function importNotice(api, enabled, folder) {
  let count = 0, firstName = '';
  return {
    record(name, status) {
      if (status !== 'success') return;
      if (count === 0) firstName = name;
      count++;
    },
    async flush() {
      if (!count) return;
      const title = count === 1 ? 'LibTV 素材已入库' : 'LibTV 已入库 ' + count + ' 项素材';
      const body = (count === 1 ? firstName : firstName + ' 等 ' + count + ' 项') + ' → ' + folder;
      count = 0;
      if (!enabled()) return;
      try {
        await api.notification.show({ title, body, mute: true, duration: 4000 });
      } catch (error) {
        console.warn('Eagle 入库通知显示失败', error.message);
      }
    }
  };
}
