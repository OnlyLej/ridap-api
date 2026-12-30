#!/usr/bin/env python3
"""Back up or restore the Turso database. Python 3.9+, no packages.
  python backup.py backup ridap.db     copy Turso into a local SQLite file
  python backup.py restore ridap.db    load that file into an EMPTY Turso database
Needs the environment variables TURSO_URL and TURSO_TOKEN."""
import json, os, sqlite3, sys, urllib.request

SKIP_DATA = {'sessions', 'outbox', 'confirms', 'ai_use'}  # short-lived, not worth keeping
PAGE = 5000

def run(statements):
    """statements: list of (sql, args). Returns one (columns, rows) per statement."""
    def arg(v):
        if v is None: return {'type': 'null'}
        if isinstance(v, int): return {'type': 'integer', 'value': str(v)}
        if isinstance(v, float): return {'type': 'float', 'value': v}
        return {'type': 'text', 'value': str(v)}
    def value(c):
        if c['type'] == 'null': return None
        return int(c['value']) if c['type'] == 'integer' else c['value']
    url = os.environ['TURSO_URL'].strip().replace('libsql://', 'https://').rstrip('/')
    body = {'requests': [{'type': 'execute', 'stmt': {'sql': s, 'args': [arg(a) for a in args]}}
                         for s, args in statements] + [{'type': 'close'}]}
    req = urllib.request.Request(url + '/v2/pipeline', json.dumps(body).encode(), {
        'Authorization': 'Bearer ' + os.environ['TURSO_TOKEN'].strip(), 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=120) as res:
        results = json.load(res)['results'][:len(statements)]
    out = []
    for r in results:
        if r['type'] != 'ok':
            sys.exit('Database error: ' + r['error']['message'])
        result = r['response']['result']
        out.append(([c['name'] for c in result['cols']], [[value(c) for c in row] for row in result['rows']]))
    return out

def query(sql, args=()):
    return run([(sql, args)])[0]

def schema():
    return query("""SELECT type, name, sql FROM sqlite_master
        WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'libsql_%' ORDER BY rowid""")[1]

def backup(path):
    if os.path.exists(path):
        sys.exit(path + ' already exists')
    db = sqlite3.connect(path)
    items = schema()
    for kind, name, sql in items:
        if kind == 'table':
            db.execute(sql)
    for kind, table, sql in items:
        if kind != 'table' or table in SKIP_DATA:
            continue
        # Page by primary key, so large tables are read only once
        if 'WITHOUT ROWID' in sql.upper():
            key = [r[0] for r in query('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk', [table])[1]]
        else:
            key = ['rowid']
        keys = ','.join(key)
        last, total = None, 0
        while True:
            where = f"WHERE ({keys}) > ({','.join('?' * len(key))})" if last else ''
            cols, rows = query(f'SELECT {keys}, * FROM "{table}" {where} ORDER BY {keys} LIMIT {PAGE}', last or [])
            if not rows:
                break
            names = cols[len(key):]
            db.executemany(f"INSERT INTO \"{table}\" ({','.join(names)}) VALUES ({','.join('?' * len(names))})",
                           [r[len(key):] for r in rows])
            last, total = rows[-1][:len(key)], total + len(rows)
        print(f'{table}: {total}')
    for kind, name, sql in items:
        if kind != 'table':
            db.execute(sql)
    db.commit()
    if db.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
        sys.exit('Backup file failed its integrity check')
    db.close()

def restore(path):
    if not os.path.isfile(path):
        sys.exit('No such file: ' + path)
    if schema():
        sys.exit('The target database is not empty. Restore into a new database.')
    db = sqlite3.connect(path)
    items = db.execute("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid").fetchall()
    for kind, name, sql in items:
        if kind == 'table':
            query(sql)
    # schema.sql creates parent tables first, so this order satisfies foreign keys
    for kind, table, sql in items:
        if kind != 'table':
            continue
        cur = db.execute(f'SELECT * FROM "{table}"')
        cols = [c[0] for c in cur.description]
        total = 0
        while rows := cur.fetchmany(500):
            marks = '(' + ','.join('?' * len(cols)) + ')'
            query(f"INSERT INTO \"{table}\" ({','.join(cols)}) VALUES {','.join([marks] * len(rows))}",
                  [v for row in rows for v in row])
            total += len(rows)
        print(f'{table}: {total}')
    for kind, name, sql in items:
        if kind != 'table':
            query(sql)

if __name__ == '__main__':
    if len(sys.argv) != 3 or sys.argv[1] not in ('backup', 'restore'):
        sys.exit(__doc__)
    (backup if sys.argv[1] == 'backup' else restore)(sys.argv[2])
