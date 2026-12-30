// Classification is not authorization. In particular, Core routing does not imply Mod IPC support.
const tools = {
  files_read: { readScope: 'direct', filesystem: true, modIPC: true },
  files_list: { readScope: 'recursive', filesystem: true, modIPC: true },
  files_find: { readScope: 'recursive', filesystem: true, modIPC: true },
  files_inspect: { readScope: 'direct', filesystem: true, modIPC: true },
  files_search: { readScope: 'recursive', filesystem: true, modIPC: true },
  files_write: { mutation: true, filesystem: true, modIPC: true },
  files_edit: { mutation: true, filesystem: true, modIPC: true },
  files_patch: { mutation: true, filesystem: true, modIPC: false },
  git_status: { readScope: 'repository' },
  git_diff: { readScope: 'repository' },
};
export const WORKSPACE_TOOLS = Object.freeze(Object.keys(tools));
const select = predicate => Object.freeze(WORKSPACE_TOOLS.filter(name => predicate(tools[name])));
export const READ_ONLY_TOOLS = select(tool => Boolean(tool.readScope));
export const FILE_MUTATIONS = select(tool => tool.mutation === true);
export const FILESYSTEM_TOOLS = select(tool => tool.filesystem === true);
export const MOD_FILESYSTEM_TOOLS = select(tool => tool.filesystem === true && tool.modIPC === true);
export const workspaceReadScope = name => READ_ONLY_TOOLS.includes(name) ? tools[name].readScope : null;
