// Native OpenCode v1 plugin. Only the two qualification tool names are recorded.
import {appendFileSync} from 'node:fs';
import {join} from 'node:path';

export const qualificationHook = async ({directory}) => {
  function record(at, {tool}) {
    if (tool === 'skill' || tool === 'onexport_identify') {
      appendFileSync(join(directory,'hook-observed.ndjson'),JSON.stringify({at,tool})+'\n',{mode:0o600});
    }
  }
  return {
    'tool.execute.before': async input => record('before',input),
    'tool.execute.after': async input => record('after',input),
  };
};
