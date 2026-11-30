package controlapi

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/accounts"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/logx"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/version"
)

const (
	backupInfoName = "backup.json"
	backupFormat   = 1
	maxBackupSize  = 16 << 20
	maxBackupFile  = 1 << 20
)

var backupAccountFile = regexp.MustCompile(`(?:^|/)accounts/(secret\.key|[A-Za-z0-9_-]{1,64}/(?:account|credentials)\.json)$`)

type BackupInfo struct {
	App      string    `json:"app"`
	Format   int       `json:"format"`
	Version  string    `json:"version"`
	Created  time.Time `json:"created"`
	System   string    `json:"system"`
	Accounts int       `json:"accounts"`
}

type BackupAccountPreview struct {
	Email       string `json:"email"`
	HasPassword bool   `json:"has_password"`
	Exists      bool   `json:"exists"`
}

type BackupContents struct {
	Info     *BackupInfo            `json:"info,omitempty"`
	Accounts []BackupAccountPreview `json:"accounts"`
}

func (s *Server) writeBackupZip(w io.Writer) error {
	list, err := s.store.List()
	if err != nil {
		return err
	}
	zw := zip.NewWriter(w)
	infoBytes, _ := json.MarshalIndent(BackupInfo{
		App:      "FoxRouter Core",
		Format:   backupFormat,
		Version:  version.Current,
		Created:  time.Now().UTC().Truncate(time.Second),
		System:   runtime.GOOS,
		Accounts: len(list),
	}, "", "  ")
	if err := writeZipEntry(zw, backupInfoName, time.Now(), bytes.NewReader(infoBytes)); err != nil {
		_ = zw.Close()
		return err
	}
	acctRoot := filepath.Join(s.dataDir, "accounts")
	if _, statErr := os.Stat(acctRoot); statErr == nil {
		walkErr := filepath.WalkDir(acctRoot, func(path string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() || !entry.Type().IsRegular() {
				return err
			}
			if strings.HasPrefix(entry.Name(), ".") || strings.HasSuffix(entry.Name(), ".tmp") {
				return nil
			}
			rel, err := filepath.Rel(s.dataDir, path)
			if err != nil {
				return err
			}
			stat, err := entry.Info()
			if err != nil {
				return nil
			}
			f, err := os.Open(path)
			if err != nil {
				return err
			}
			defer f.Close()
			return writeZipEntry(zw, filepath.ToSlash(rel), stat.ModTime(), f)
		})
		if walkErr != nil {
			_ = zw.Close()
			return walkErr
		}
	}
	return zw.Close()
}

func writeZipEntry(zw *zip.Writer, name string, modified time.Time, r io.Reader) error {
	w, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Deflate, Modified: modified})
	if err != nil {
		return err
	}
	_, err = io.Copy(w, r)
	return err
}

func openBackupArchive(dataDir string, data []byte) (*accounts.Store, *BackupInfo, func(), error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, nil, nil, errors.New("invalid backup archive: not a valid zip file")
	}
	tmpDir, err := os.MkdirTemp(dataDir, ".backup-import-")
	if err != nil {
		return nil, nil, nil, err
	}
	cleanup := func() { _ = os.RemoveAll(tmpDir) }

	var info *BackupInfo
	found := false
	for _, f := range zr.File {
		name := strings.TrimPrefix(f.Name, "./")
		if name == backupInfoName {
			var parsed BackupInfo
			if r, err := f.Open(); err == nil {
				_ = json.NewDecoder(io.LimitReader(r, maxBackupFile)).Decode(&parsed)
				_ = r.Close()
				info = &parsed
			}
			continue
		}
		m := backupAccountFile.FindStringSubmatch(name)
		if m == nil || f.FileInfo().IsDir() || f.UncompressedSize64 > maxBackupFile {
			continue
		}
		target := filepath.Join(tmpDir, "accounts", filepath.FromSlash(m[1]))
		if err := extractZipEntry(f, target); err != nil {
			cleanup()
			return nil, nil, nil, err
		}
		found = true
	}
	if !found {
		cleanup()
		return nil, nil, nil, errors.New("no Firefox accounts found inside backup archive")
	}
	store, err := accounts.OpenStore(tmpDir)
	if err != nil {
		cleanup()
		return nil, nil, nil, err
	}
	return store, info, cleanup, nil
}

func extractZipEntry(f *zip.File, target string) error {
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	r, err := f.Open()
	if err != nil {
		return fmt.Errorf("reading %s: %w", f.Name, err)
	}
	defer r.Close()
	out, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, io.LimitReader(r, maxBackupFile)); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

func (s *Server) InspectBackup(data []byte) (BackupContents, error) {
	src, info, cleanup, err := openBackupArchive(s.dataDir, data)
	if err != nil {
		return BackupContents{}, err
	}
	defer cleanup()

	list, err := src.List()
	if err != nil {
		return BackupContents{}, err
	}
	existing, err := s.store.List()
	if err != nil {
		return BackupContents{}, err
	}

	out := BackupContents{Info: info, Accounts: []BackupAccountPreview{}}
	for _, acc := range list {
		creds, err := src.Credentials(acc.ID)
		if err != nil || creds.RefreshToken == "" {
			continue
		}
		exists := false
		for _, ex := range existing {
			if acc.Email != "" && strings.EqualFold(ex.Email, acc.Email) {
				exists = true
				break
			}
		}
		out.Accounts = append(out.Accounts, BackupAccountPreview{
			Email:       acc.Email,
			HasPassword: src.HasPassword(acc.ID),
			Exists:      exists,
		})
	}
	if len(out.Accounts) == 0 {
		return BackupContents{}, errors.New("no usable Firefox account tokens found in backup")
	}
	return out, nil
}

func (s *Server) ImportBackup(data []byte) (added int, updated int, err error) {
	src, _, cleanup, err := openBackupArchive(s.dataDir, data)
	if err != nil {
		return 0, 0, err
	}
	defer cleanup()

	list, err := src.List()
	if err != nil {
		return 0, 0, err
	}
	now := time.Now()
	for _, from := range list {
		creds, err := src.Credentials(from.ID)
		if err != nil || creds.RefreshToken == "" {
			continue
		}
		acc, created, err := s.store.Add(from.Email, creds, now)
		if err != nil {
			return added, updated, err
		}
		if password, err := src.Password(from.ID); err == nil && password != "" {
			_ = s.store.SetPassword(acc.ID, password)
		}
		if from.DeviceID != "" {
			_ = s.store.SaveDevice(acc.ID, from.DeviceID, from.DeviceToken)
		}
		if created {
			added++
			s.appendOrderID(acc.ID)
			logx.Info("imported Firefox account from backup email=%s id=%s", logx.Email(acc.Email), acc.ID)
		} else {
			updated++
		}
	}
	if added+updated == 0 {
		return 0, 0, errors.New("no usable Firefox accounts imported")
	}
	return added, updated, nil
}
