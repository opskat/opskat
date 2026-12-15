//go:build darwin

package localfs_svc

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Foundation

#import <Foundation/Foundation.h>
#include <stdlib.h>

static int opskat_trash_item(const char *path, char **out_trashed_path, char **out_err) {
	@autoreleasepool {
		NSString *nsPath = [NSString stringWithUTF8String:path];
		if (nsPath == nil) {
			if (out_err != NULL) {
				*out_err = strdup("invalid UTF-8 path");
			}
			return -1;
		}
		NSURL *srcURL = [NSURL fileURLWithPath:nsPath];
		NSURL *resultingURL = nil;
		NSError *error = nil;
		BOOL ok = [[NSFileManager defaultManager] trashItemAtURL:srcURL
		                                        resultingItemURL:&resultingURL
		                                                   error:&error];
		if (!ok) {
			if (out_err != NULL) {
				const char *msg = error ? [[error localizedDescription] UTF8String] : "trashItemAtURL failed";
				*out_err = strdup(msg ? msg : "trashItemAtURL failed");
			}
			return -1;
		}
		if (out_trashed_path != NULL && resultingURL != nil) {
			const char *resPath = [[resultingURL path] UTF8String];
			if (resPath != NULL) {
				*out_trashed_path = strdup(resPath);
			}
		}
		return 0;
	}
}
*/
import "C"

import (
	"fmt"
	"unsafe"
)

func trashPath(path string) (string, error) {
	cPath := C.CString(path)
	defer C.free(unsafe.Pointer(cPath))

	var cTrashed *C.char
	var cErr *C.char
	rc := C.opskat_trash_item(cPath, &cTrashed, &cErr)
	if cTrashed != nil {
		defer C.free(unsafe.Pointer(cTrashed))
	}
	if cErr != nil {
		defer C.free(unsafe.Pointer(cErr))
	}
	if rc != 0 {
		msg := "移入废纸篓失败"
		if cErr != nil {
			msg = C.GoString(cErr)
		}
		return "", fmt.Errorf("移入废纸篓失败: %s", msg)
	}
	if cTrashed != nil {
		return C.GoString(cTrashed), nil
	}
	return "", nil
}
