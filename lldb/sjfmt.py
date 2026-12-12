# sjfmt -- LLDB data formatters for SuperJ --debug builds, used by the VS Code extension.
#
# Loaded with `command script import sjfmt.py`. It shows values the way SuperJ sees them,
# following the DWARF a --debug build emits (the same layout the IntelliJ plugin's sjlldb.py reads):
#   * String is `{ vtable, type_id, char* data }`; the byte length is the int32 just before
#     `data` (top bit is the runtime's ASCII flag). Shown as its text.
#   * An array is `{ i32 length, i32 elem_size, T data[] }`. Shown as `int[3] {1, 2, 3}`, with
#     one child per element.
#   * An object is a pointer to its fields; the header (__vtable, __type_id) is hidden.
import lldb

MAX_ELEMS = 1000     # children listed for one array
PREVIEW_ELEMS = 10   # elements shown in an array's one-line summary
MAX_STR = 512        # bytes of a String shown


def _base_type(v):
    t = (v.GetTypeName() or '').strip()
    while t.endswith('*'):
        t = t[:-1].rstrip()
    return t


def _is_ref(v):
    try:
        return v.GetType().GetCanonicalType().IsPointerType()
    except Exception:
        return v.TypeIsPointerType()


def _null(v):
    # LLDB hands a pointer's formatters the pointer or, when it expands it, the pointee.
    return _is_ref(v) and v.GetValueAsUnsigned() == 0


def _string_text(v):
    try:
        d = v.GetChildMemberWithName('data')
        addr = d.GetValueAsUnsigned() if d and d.IsValid() else 0
        if addr == 0:
            return None
        err = lldb.SBError()
        proc = v.GetProcess()
        n = proc.ReadUnsignedFromMemory(addr - 4, 4, err)
        if not err.Success():
            return None
        n &= 0x7fffffff
        raw = proc.ReadMemory(addr, min(n, MAX_STR), err) if n > 0 else b''
        if not err.Success():
            return None
        s = raw.decode('utf-8', 'replace').replace('\\', '\\\\').replace('"', '\\"').replace('\0', '\\0')
        return '"' + s + ('..."' if n > MAX_STR else '"')
    except Exception:
        return None


def _scalar(v):
    if v is None or not v.IsValid():
        return '?'
    t = (v.GetTypeName() or '').strip()
    if t == 'bool':
        return 'true' if v.GetValueAsUnsigned() else 'false'
    if t in ('char', 'signed char'):
        return str(v.GetValueAsSigned())
    if t == 'char32_t':
        try:
            return "'" + chr(v.GetValueAsUnsigned()) + "'"
        except Exception:
            return str(v.GetValueAsUnsigned())
    if t == 'String *':
        return 'null' if _null(v) else (_string_text(v) or 'String')
    if t.endswith('*'):
        return 'null' if _null(v) else (v.GetSummary() or _base_type(v) + '@' + hex(v.GetValueAsUnsigned()))
    return v.GetSummary() or v.GetValue() or ''


def string_summary(valobj, internal_dict):
    v = valobj.GetNonSyntheticValue()
    if _null(v):
        return 'null'
    s = _string_text(v)
    return s if s is not None else 'String'


class ArrayProvider:
    def __init__(self, valobj, internal_dict):
        self.v = valobj
        self.update()

    def update(self):
        self.length = 0
        self.data = None
        try:
            if _null(self.v):
                return False
            length = self.v.GetChildMemberWithName('length').GetValueAsSigned()
            data = self.v.GetChildMemberWithName('data')
            if length >= 0 and data and data.IsValid():
                self.length, self.data = length, data
        except Exception:
            pass
        return False

    def num_children(self):
        return min(self.length, MAX_ELEMS)

    def get_child_index(self, name):
        try:
            return int(name.lstrip('[').rstrip(']'))
        except Exception:
            return -1

    def get_child_at_index(self, i):
        if self.data is None or i < 0 or i >= self.length:
            return None
        # The DWARF array is open-ended (count -1); a synthetic child reads past the declared bound.
        c = self.data.GetChildAtIndex(i, lldb.eNoDynamicValues, True)
        return c.Clone('[' + str(i) + ']') if c and c.IsValid() else None

    def has_children(self):
        return self.length > 0


def array_summary(valobj, internal_dict):
    v = valobj.GetNonSyntheticValue()
    if _null(v):
        return 'null'
    p = ArrayProvider(v, internal_dict)
    elem = _base_type(v)[:-2]
    shown = [_scalar(p.get_child_at_index(i)) for i in range(min(p.length, PREVIEW_ELEMS))]
    more = ', ...' if p.length > PREVIEW_ELEMS else ''
    return elem + '[' + str(p.length) + '] {' + ', '.join(shown) + more + '}'


class ObjectProvider:
    """An object reference: its fields, without the __vtable/__type_id header."""

    def __init__(self, valobj, internal_dict):
        self.v = valobj
        self.update()

    def update(self):
        self.kids = []
        if _null(self.v) or _base_type(self.v) == 'String':
            return False
        for i in range(self.v.GetNumChildren()):
            c = self.v.GetChildAtIndex(i)
            if c and c.IsValid() and not (c.GetName() or '').startswith('__'):
                self.kids.append(c)
        return False

    def num_children(self):
        return len(self.kids)

    def get_child_index(self, name):
        for i, c in enumerate(self.kids):
            if c.GetName() == name:
                return i
        return -1

    def get_child_at_index(self, i):
        return self.kids[i] if 0 <= i < len(self.kids) else None

    def has_children(self):
        return len(self.kids) > 0


def object_summary(valobj, internal_dict):
    v = valobj.GetNonSyntheticValue()
    if _null(v):
        return 'null'
    if _base_type(v) == 'String':
        s = _string_text(v)
        if s is not None:
            return s
    if not _is_ref(v):
        return None
    return _base_type(v) + '@' + hex(v.GetValueAsUnsigned())


def __lldb_init_module(debugger, internal_dict):
    m = __name__
    run = debugger.HandleCommand
    run('type category define -e superj -l c++')
    run('type summary add -w superj -x "^.+\\[\\] \\*$" -F ' + m + '.array_summary')
    run('type synthetic add -w superj -x "^.+\\[\\] \\*$" -l ' + m + '.ArrayProvider')
    # Object references: a capitalized SuperJ class name (optionally package-qualified).
    run('type summary add -w superj -x "^([a-z_][A-Za-z0-9_]*\\.)*[A-Z][A-Za-z0-9_$]* \\*$" -F ' + m + '.object_summary')
    run('type synthetic add -w superj -x "^([a-z_][A-Za-z0-9_]*\\.)*[A-Z][A-Za-z0-9_$]* \\*$" -l ' + m + '.ObjectProvider')
    run('type category enable superj')

