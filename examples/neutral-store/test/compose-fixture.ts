// Shape returned by Compose config for the three managed storage paths.
export function composeFixture(project: string, workspace: string, alternate = false, port?: string) {
  const volume = (name: string) => ({ name, labels: { 'com.openlup.starter.workspace': workspace } });
  const mount = (source: string, target: string) => ({ source, type: 'volume', target });
  const socket = mount('installation-socket', '/var/run/postgresql');
  const catalogue = mount('catalogue-builds', '/application/.context/catalogue-builds');
  return {
    name: project,
    volumes: {
      database: volume(alternate ? project + '_alternative_database' : project + '_database'),
      'installation-socket': volume(alternate ? project + '_alternative_socket' : project + '_installation-socket'),
      'catalogue-builds': volume(alternate ? project + '_alternative_publication' : project + '_catalogue-builds'),
    },
    services: {
      database: { volumes: [mount('database', '/var/lib/postgresql/data'), socket] },
      installation: { volumes: [socket, catalogue] },
      application: { volumes: [catalogue], ports: port ? [{ host_ip: '127.0.0.1', published: port, target: Number(port) }] : [] },
    },
  };
}
