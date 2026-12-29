// Windows data cleanup: protect shell roots and pin directory names while enumerating.
#pragma once
#include <shlobj.h>
#include <string>
#include <vector>

namespace uninstall_data {
struct Failure { std::wstring path; DWORD error; };
using Failures = std::vector<Failure>;
inline DWORD Record(Failures* failures, const std::wstring& path, DWORD error) {
    if (error && failures) failures->push_back({path, error});
    return error;
}
struct Handles {
    std::vector<HANDLE> values;
    Handles() = default;
    Handles(const Handles&) = delete;
    Handles& operator=(const Handles&) = delete;
    ~Handles() { for (HANDLE value : values) CloseHandle(value); }
};

inline bool Contains(const std::wstring& parent, const std::wstring& child) {
    return _wcsicmp(parent.c_str(), child.c_str()) == 0
        || (child.size() > parent.size() && child[parent.size()] == L'\\'
            && _wcsnicmp(parent.c_str(), child.c_str(), parent.size()) == 0);
}

inline bool Normalize(LPCWSTR input, std::wstring& result) {
    if (!input || wcslen(input) < 4 || input[1] != L':' || input[2] != L'\\') return false;
    if (wcspbrk(input + 3, L"/:*?\"<>|\r\n\t")) return false;
    WCHAR buffer[32768];
    DWORD length = GetFullPathNameW(input, ARRAYSIZE(buffer), buffer, nullptr);
    if (!length || length >= ARRAYSIZE(buffer)) return false;
    result.assign(buffer, length);
    length = GetLongPathNameW(result.c_str(), buffer, ARRAYSIZE(buffer));
    if (length > 0 && length < ARRAYSIZE(buffer)) result.assign(buffer, length);
    while (result.size() > 3 && result.back() == L'\\') result.pop_back();
    if (result.size() <= 3 || GetDriveTypeW(result.substr(0, 3).c_str()) != DRIVE_FIXED) return false;
    for (size_t start = 3; start < result.size();) {
        size_t end = result.find(L'\\', start);
        if (end == std::wstring::npos) end = result.size();
        if (end == start || result[end - 1] == L'.' || result[end - 1] == L' ') return false;
        start = end + 1;
    }
    return true;
}

// The Shanqiao home accepts exactly the spellings the application resolves: an
// unset or blank value means its own default, `~` and `~/…` are relative to the
// user profile, and a relative root is relative to that same profile — the
// application expands it with `homedir()`, so both sides must agree or a valid
// installation could never be uninstalled. Nothing here reads DSH's `DSH_HOME`.
inline bool NormalizeHome(LPCWSTR input, std::wstring& result) {
    std::wstring value = input ? input : L"";
    // The application trims the value with JavaScript `String.prototype.trim`,
    // whose set is exactly WhiteSpace + LineTerminator: TAB, LF, VT, FF, CR,
    // SPACE, NBSP, U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F,
    // U+3000 and U+FEFF. Trimming anything else would resolve a different
    // directory than the application protects — U+0085, for instance, is part
    // of a legal directory name there.
    const auto trimmable = [](wchar_t c) {
        return (c >= 0x0009 && c <= 0x000D) || c == L' ' || c == 0x00A0 || c == 0x1680
            || (c >= 0x2000 && c <= 0x200A) || c == 0x2028 || c == 0x2029
            || c == 0x202F || c == 0x205F || c == 0x3000 || c == 0xFEFF;
    };
    auto begin = value.begin();
    auto end = value.end();
    while (begin != end && trimmable(*begin)) ++begin;
    while (begin != end && trimmable(*(end - 1))) --end;
    value.assign(begin, end);
    if (value.empty()) value = L"~/.shanqiao";
    for (auto& character : value) if (character == L'/') character = L'\\';
    const bool absolute = value.size() >= 3 && value[1] == L':' && value[2] == L'\\';
    // A UNC, root-relative or drive-relative value cannot be safely mapped to a local profile.
    if (value.front() == L'\\' || (!absolute && value.find(L':') != std::wstring::npos)) return false;
    if (!absolute) {
        WCHAR buffer[32768];
        DWORD length = GetEnvironmentVariableW(L"USERPROFILE", buffer, ARRAYSIZE(buffer));
        std::wstring profile;
        if (length && length < ARRAYSIZE(buffer)) profile.assign(buffer, length);
        else {
            if (length) return false;
            PWSTR folder = nullptr;
            if (FAILED(SHGetKnownFolderPath(FOLDERID_Profile, KF_FLAG_DONT_VERIFY, nullptr, &folder))) return false;
            profile = folder;
            CoTaskMemFree(folder);
        }
        if (value == L"~") value = profile;
        else if (value.compare(0, 2, L"~\\") == 0) value = profile + value.substr(1);
        else value = profile + L"\\" + value;
    }
    return Normalize(value.c_str(), result);
}

// Compare the live junction target too, including default roots created by another product.
inline DWORD CheckHomeTarget(const std::wstring& path, const std::wstring& home) {
    if (Contains(path, home) || Contains(home, path)) return ERROR_ACCESS_DENIED;
    HANDLE handle = CreateFileW((L"\\\\?\\" + home).c_str(), FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
        const DWORD error = GetLastError();
        return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ? ERROR_SUCCESS : error;
    }
    WCHAR buffer[32768];
    const DWORD length = GetFinalPathNameByHandleW(handle, buffer, ARRAYSIZE(buffer), FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    CloseHandle(handle);
    std::wstring actual;
    if (length < 8 || length >= ARRAYSIZE(buffer) || wcsncmp(buffer, L"\\\\?\\", 4) != 0
        || !Normalize(buffer + 4, actual)) return ERROR_INVALID_NAME;
    return Contains(path, actual) || Contains(actual, path) ? ERROR_ACCESS_DENIED : ERROR_SUCCESS;
}

// Enumerate all launch-time overrides, including roots no longer present in the environment.
inline DWORD CheckRecordedHomes(HKEY key, const std::wstring& path) {
    for (DWORD index = 0;; ++index) {
        WCHAR name[65], value[32768];
        DWORD length = ARRAYSIZE(name), bytes = sizeof(value), type = 0;
        const LSTATUS status = RegEnumValueW(key, index, name, &length, nullptr, &type,
            reinterpret_cast<BYTE*>(value), &bytes);
        if (status == ERROR_NO_MORE_ITEMS) return ERROR_SUCCESS;
        if (status != ERROR_SUCCESS) return status;
        if (type != REG_SZ || bytes < sizeof(WCHAR) || bytes % sizeof(WCHAR)
            || value[bytes / sizeof(WCHAR) - 1] != L'\0' || wcslen(value) + 1 != bytes / sizeof(WCHAR)) return ERROR_INVALID_DATA;
        std::wstring home;
        if (!Normalize(value, home)) return ERROR_INVALID_NAME;
        const DWORD separation = CheckHomeTarget(path, home);
        if (separation) return separation;
    }
}

// Neither the installation nor any cleanup target may own either product's data.
inline DWORD CheckHomeSeparation(const std::wstring& path, LPCWSTR protectedRoot) {
    for (LPCWSTR root : {protectedRoot, L"~/.shanqiao", L"~/.dsh"}) {
        std::wstring home;
        if (!NormalizeHome(root, home)) return ERROR_INVALID_NAME;
        const DWORD separation = CheckHomeTarget(path, home);
        if (separation) return separation;
    }
    HKEY key = nullptr;
    const LSTATUS status = RegOpenKeyExW(HKEY_CURRENT_USER, L"Software\\Shanqiao\\AIPlatform\\ProtectedHomes",
        0, KEY_QUERY_VALUE | KEY_WOW64_64KEY, &key);
    if (status == ERROR_FILE_NOT_FOUND) return ERROR_SUCCESS;
    if (status != ERROR_SUCCESS) return status;
    const DWORD result = CheckRecordedHomes(key, path);
    RegCloseKey(key);
    return result;
}

// Listing access takes part in share checks, so the open handle refuses the DELETE access a rename or removal needs.
inline DWORD Pin(const std::wstring& path, Handles& handles) {
    HANDLE handle = CreateFileW((L"\\\\?\\" + path).c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (handle == INVALID_HANDLE_VALUE) return GetLastError();
    handles.values.push_back(handle);
    BY_HANDLE_FILE_INFORMATION info{};
    if (!GetFileInformationByHandle(handle, &info)) return GetLastError();
    if (!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)
        || (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) return ERROR_ACCESS_DENIED;
    return ERROR_SUCCESS;
}

inline DWORD Unlink(const std::wstring& extended, DWORD attributes) {
    if (attributes & FILE_ATTRIBUTE_READONLY) SetFileAttributesW(extended.c_str(), FILE_ATTRIBUTE_NORMAL);
    const BOOL removed = (attributes & FILE_ATTRIBUTE_DIRECTORY)
        ? RemoveDirectoryW(extended.c_str()) : DeleteFileW(extended.c_str());
    return removed ? ERROR_SUCCESS : GetLastError();
}

// Every sibling is attempted; the first error is returned after the whole tree has been visited.
inline DWORD RemoveTree(const std::wstring& path, Failures* failures = nullptr) {
    const std::wstring extended = L"\\\\?\\" + path;
    DWORD attributes = GetFileAttributesW(extended.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES) {
        DWORD error = GetLastError();
        return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ? ERROR_SUCCESS : Record(failures, path, error);
    }
    DWORD first = ERROR_SUCCESS;
    if ((attributes & FILE_ATTRIBUTE_DIRECTORY) && !(attributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
        Handles pinned;
        DWORD error = Pin(path, pinned);
        if (error) return Record(failures, path, error);
        WIN32_FIND_DATAW entry{};
        HANDLE search = FindFirstFileW((extended + L"\\*").c_str(), &entry);
        if (search == INVALID_HANDLE_VALUE) {
            error = GetLastError();
            if (error != ERROR_FILE_NOT_FOUND) return Record(failures, path, error);
        } else {
            do {
                if (wcscmp(entry.cFileName, L".") == 0 || wcscmp(entry.cFileName, L"..") == 0) continue;
                error = RemoveTree(path + L"\\" + entry.cFileName, failures);
                if (error && !first) first = error;
            } while (FindNextFileW(search, &entry));
            error = GetLastError();
            FindClose(search);
            if (error != ERROR_NO_MORE_FILES && !first) first = Record(failures, path, error);
        }
    }
    DWORD error = Record(failures, path, Unlink(extended, attributes));
    return first ? first : error;
}

// Never select a shell folder, its ancestor, Windows/Program Files descendants,
// a path overlapping the installation, or a path overlapping the protected root
// (the configured Harness home). Linked descendants are unlinked only.
inline DWORD Remove(LPCWSTR input, LPCWSTR installation, LPCWSTR protectedRoot, Failures* failures = nullptr) {
    std::wstring path, install;
    if (!Normalize(input, path) || !Normalize(installation, install)) return ERROR_INVALID_NAME;
    if (Contains(path, install) || Contains(install, path)) return ERROR_ACCESS_DENIED;
    const DWORD separation = CheckHomeSeparation(path, protectedRoot);
    if (separation) return separation;
    struct ComScope {
        HRESULT result = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
        ~ComScope() { if (SUCCEEDED(result)) CoUninitialize(); }
    } com;
    if (FAILED(com.result) && com.result != RPC_E_CHANGED_MODE) return ERROR_ACCESS_DENIED;
    // This helper is x86; the x64 Program Files known-folder id is unavailable to it.
    WCHAR nativePrograms[32768];
    DWORD bytes = sizeof(nativePrograms);
    if (RegGetValueW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion", L"ProgramFilesDir",
        RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY, nullptr, nativePrograms, &bytes) != ERROR_SUCCESS) return ERROR_ACCESS_DENIED;
    std::wstring nativeFolder;
    if (!Normalize(nativePrograms, nativeFolder) || Contains(path, nativeFolder) || Contains(nativeFolder, path)) return ERROR_ACCESS_DENIED;
    const KNOWNFOLDERID* protectedFolders[] = {&FOLDERID_Profile, &FOLDERID_RoamingAppData,
        &FOLDERID_LocalAppData, &FOLDERID_Desktop, &FOLDERID_Documents, &FOLDERID_Downloads,
        &FOLDERID_Pictures, &FOLDERID_Music, &FOLDERID_Videos, &FOLDERID_Public, &FOLDERID_ProgramData,
        &FOLDERID_Windows, &FOLDERID_ProgramFiles, &FOLDERID_ProgramFilesX86};
    for (const KNOWNFOLDERID* id : protectedFolders) {
        PWSTR value = nullptr;
        HRESULT result = SHGetKnownFolderPath(*id, KF_FLAG_DONT_VERIFY, nullptr, &value);
        if (FAILED(result)) return ERROR_ACCESS_DENIED;
        // Known-folder paths are already full paths; a redirected folder on another volume must stay protected.
        const std::wstring folder(value);
        CoTaskMemFree(value);
        if (Contains(path, folder)) return ERROR_ACCESS_DENIED;
        if ((id == &FOLDERID_Windows || id == &FOLDERID_ProgramFiles || id == &FOLDERID_ProgramFilesX86)
            && Contains(folder, path)) return ERROR_ACCESS_DENIED;
    }
    Handles parents;
    for (size_t end = path.find(L'\\', 3); end != std::wstring::npos; end = path.find(L'\\', end + 1)) {
        DWORD error = Pin(path.substr(0, end), parents);
        if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) return ERROR_SUCCESS;
        if (error) return error;
    }
    // A selected root must be a real directory, even though links inside it may be removed.
    {
        Handles root;
        DWORD error = Pin(path, root);
        if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) return ERROR_SUCCESS;
        if (error) return error;
    }
    return RemoveTree(path, failures);
}

// Remove the ordinary, empty directories between a removed path and its stop ancestor.
// A linked or populated parent ends the walk; the stop directory itself is never removed.
inline DWORD RemoveEmptyParents(LPCWSTR input, LPCWSTR stopInput, LPCWSTR protectedRoot = nullptr) {
    std::wstring path, stop;
    if (!Normalize(input, path) || !Normalize(stopInput, stop)) return ERROR_INVALID_NAME;
    if (!Contains(stop, path) || _wcsicmp(stop.c_str(), path.c_str()) == 0) return ERROR_ACCESS_DENIED;
    for (size_t end = path.rfind(L'\\'); end != std::wstring::npos && end > stop.size(); end = path.rfind(L'\\', end - 1)) {
        const DWORD separation = CheckHomeSeparation(path.substr(0, end), protectedRoot);
        if (separation) return separation;
        const std::wstring parent = L"\\\\?\\" + path.substr(0, end);
        const DWORD attributes = GetFileAttributesW(parent.c_str());
        if (attributes == INVALID_FILE_ATTRIBUTES) return GetLastError();
        if (!(attributes & FILE_ATTRIBUTE_DIRECTORY) || (attributes & FILE_ATTRIBUTE_REPARSE_POINT)) return ERROR_ACCESS_DENIED;
        if (!RemoveDirectoryW(parent.c_str())) return GetLastError();
    }
    return ERROR_SUCCESS;
}
}
