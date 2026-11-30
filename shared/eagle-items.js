export async function save(item) {
  if (await item.save() === false) throw Error('Eagle 素材属性保存失败');
}
export async function getImported(api, file, options) {
  const id = await api.item.addFromPath(file, options);
  if (!id) throw Error('Eagle 导入失败');
  const item = await api.item.getById(id);
  if (!item?.filePath) throw Error('无法取得新素材的文件路径');
  return item;
}
export async function attach(item, folder) {
  if (folder && !item.folders.includes(folder)) {
    item.folders = [...item.folders, folder];
    await save(item);
  }
}
