#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>

extern bool cs_request_quit(void);
extern int cs_navigation(const char *destination, const char *source, bool sourceMain,
                         bool hasTarget, bool targetMain, bool linkActivated);
extern void cs_drag(int kind, const char *paths, double x, double y);
extern char *cs_download_begin(uintptr_t key, const char *url, const char *name);
extern void cs_download_end(uintptr_t key, bool success);
extern void cs_free_path(char *ptr);

static NSArray<NSString *> *finderPaths(id<NSDraggingInfo> info) {
    if (info.draggingSource != nil) return @[];
    NSDictionary *options = @{NSPasteboardURLReadingFileURLsOnlyKey: @YES};
    NSArray<NSURL *> *urls = [info.draggingPasteboard readObjectsForClasses:@[NSURL.class] options:options];
    NSMutableArray *paths = [NSMutableArray array];
    for (NSURL *url in urls) {
        NSString *path = url.filePathURL.path;
        if (path != nil) [paths addObject:path];
    }
    return paths;
}

static void sendDrag(NSView *view, id<NSDraggingInfo> info, int kind, NSArray *paths) {
    NSPoint pos = [view convertPoint:info.draggingLocation fromView:nil];
    NSData *json = [NSJSONSerialization dataWithJSONObject:paths options:0 error:nil];
    NSString *list = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
    // NSView's coordinate space already uses logical points on a Retina display.
    cs_drag(kind, list.UTF8String, pos.x, view.isFlipped ? pos.y : NSHeight(view.bounds) - pos.y);
}

// Apply only these drag selectors to the actual Wry subclass. No ivar or object layout changes.
// Browser-local drags go straight to WKWebView, keeping native HTML5 drag data intact.
@interface CSFileDrag : WKWebView
@end
@implementation CSFileDrag
- (NSDragOperation)draggingEntered:(id<NSDraggingInfo>)sender {
    NSArray *paths = finderPaths(sender);
    if (paths.count == 0) return [super draggingEntered:sender];
    sendDrag(self, sender, 0, paths);
    return NSDragOperationCopy;
}
- (NSDragOperation)draggingUpdated:(id<NSDraggingInfo>)sender {
    if (finderPaths(sender).count == 0) return [super draggingUpdated:sender];
    sendDrag(self, sender, 1, @[]);
    return NSDragOperationCopy;
}
- (void)draggingExited:(id<NSDraggingInfo>)sender {
    if (finderPaths(sender).count == 0) { [super draggingExited:sender]; return; }
    sendDrag(self, sender, 2, @[]);
}
- (BOOL)performDragOperation:(id<NSDraggingInfo>)sender {
    NSArray *paths = finderPaths(sender);
    if (paths.count == 0) return [super performDragOperation:sender];
    sendDrag(self, sender, 3, paths);
    return YES;
}
@end

// Wry can receive a popup through either delegate. Cancelling here consumes
// the action once, while normal local loads retain Wry’s download policy.
typedef NS_ENUM(int, CSNavigationDecision) { CSCancel, CSDelegate, CSAllowPreview, CSOpenInMain, CSOpenExternal };
static CSNavigationDecision navigationDecision(WKWebView *view, WKNavigationAction *action, BOOL popup) {
    WKFrameInfo *target = popup ? nil : action.targetFrame;
    CSNavigationDecision decision = cs_navigation(action.request.URL.absoluteString.UTF8String ?: "",
        action.sourceFrame.request.URL.absoluteString.UTF8String ?: "", !action.sourceFrame || action.sourceFrame.mainFrame,
        target != nil, target.mainFrame, action.navigationType == WKNavigationTypeLinkActivated);
    if (decision == CSOpenInMain) [view loadRequest:action.request];
    return decision;
}

@interface CSNavigation : NSObject <WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate>
@property(nonatomic, strong) id<WKNavigationDelegate> original;
@property(nonatomic, strong) id<WKUIDelegate> originalUI;
@end
@implementation CSNavigation
- (BOOL)respondsToSelector:(SEL)sel {
    return [super respondsToSelector:sel] || [_original respondsToSelector:sel] || [_originalUI respondsToSelector:sel];
}
- (id)forwardingTargetForSelector:(SEL)sel { return [_original respondsToSelector:sel] ? (id)_original : (id)_originalUI; }
- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))reply {
    CSNavigationDecision decision = navigationDecision(view, action, NO);
    if (decision == CSDelegate) {
        [_original webView:view decidePolicyForNavigationAction:action decisionHandler:reply];
    } else {
        reply(decision == CSAllowPreview ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
    }
}
- (WKWebView *)webView:(WKWebView *)view createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
    forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    navigationDecision(view, action, YES);
    return nil;
}
- (void)webView:(WKWebView *)view navigationAction:(WKNavigationAction *)action didBecomeDownload:(WKDownload *)download {
    download.delegate = self;
}
- (void)webView:(WKWebView *)view navigationResponse:(WKNavigationResponse *)response didBecomeDownload:(WKDownload *)download {
    download.delegate = self;
}
- (void)download:(WKDownload *)download decideDestinationUsingResponse:(NSURLResponse *)response
    suggestedFilename:(NSString *)filename completionHandler:(void (^)(NSURL *))reply {
    // Wry uniquifies the name before its Rust hook and drops the path at finish.
    // WKDownload supplies both the server-suggested name and a stable download identity.
    const char *url = download.originalRequest.URL.absoluteString.UTF8String;
    char *path = url ? cs_download_begin((uintptr_t)(__bridge void *)download, url, filename.UTF8String) : NULL;
    if (!path) { reply(nil); return; }
    NSURL *destination = [NSURL fileURLWithPath:[NSString stringWithUTF8String:path]];
    cs_free_path(path);
    reply(destination);
}
- (void)download:(WKDownload *)download willPerformHTTPRedirection:(NSHTTPURLResponse *)response
    newRequest:(NSURLRequest *)request decisionHandler:(void (^)(WKDownloadRedirectPolicy))reply {
    NSURL *origin = download.originalRequest.URL;
    NSURL *next = request.URL;
    BOOL same = [next.scheme isEqualToString:origin.scheme] && [next.host isEqualToString:origin.host] &&
                [next.port isEqual:origin.port] && !next.user && !next.password;
    reply(same ? WKDownloadRedirectPolicyAllow : WKDownloadRedirectPolicyCancel);
}
- (void)downloadDidFinish:(WKDownload *)download { cs_download_end((uintptr_t)(__bridge void *)download, true); }
- (void)download:(WKDownload *)download didFailWithError:(NSError *)error resumeData:(NSData *)data {
    cs_download_end((uintptr_t)(__bridge void *)download, false);
}
@end

static NSApplicationTerminateReply shouldTerminate(id self, SEL cmd, NSApplication *app) {
    (void)self; (void)cmd; (void)app;
    return cs_request_quit() ? NSTerminateCancel : NSTerminateNow;
}
void cs_install(void *pointer) {
    WKWebView *view = (__bridge WKWebView *)pointer;
    // Inject the four selectors into a private subclass of this instance's concrete class.
    Class cls = objc_allocateClassPair(object_getClass(view), "CSFinderWebView", 0);
    if (cls) {
        for (NSString *name in @[@"draggingEntered:", @"draggingUpdated:", @"draggingExited:", @"performDragOperation:"]) {
            SEL sel = NSSelectorFromString(name);
            Method method = class_getInstanceMethod(CSFileDrag.class, sel);
            class_addMethod(cls, sel, method_getImplementation(method), method_getTypeEncoding(method));
        }
        objc_registerClassPair(cls);
        object_setClass(view, cls);
    }
    [view registerForDraggedTypes:[view.registeredDraggedTypes arrayByAddingObject:NSPasteboardTypeFileURL]];
    CSNavigation *delegate = [CSNavigation new];
    delegate.original = view.navigationDelegate;
    delegate.originalUI = view.UIDelegate;
    objc_setAssociatedObject(view, @selector(navigationDelegate), delegate, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    view.navigationDelegate = delegate;
    view.UIDelegate = delegate;
    // Dock Quit and Apple events use NSApplication termination before Tao sees an exit request.
    class_replaceMethod(object_getClass(NSApp.delegate), @selector(applicationShouldTerminate:),
                        (IMP)shouldTerminate, "Q@:@");
}
void cs_edited(void *window, bool edited) { [(__bridge NSWindow *)window setDocumentEdited:edited]; }
char *cs_directory(const char *title, const char *path, const char *button) {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.title = [NSString stringWithUTF8String:title];
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = NO;
    panel.canCreateDirectories = YES;
    if (*button) panel.prompt = [NSString stringWithUTF8String:button];
    if (*path) panel.directoryURL = [NSURL fileURLWithPath:[NSString stringWithUTF8String:path] isDirectory:YES];
    if ([panel runModal] != NSModalResponseOK) return NULL;
    return strdup(panel.URL.path.UTF8String);
}
