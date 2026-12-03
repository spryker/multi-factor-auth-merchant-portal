import { HttpClient } from '@angular/common/http';
import {
    AfterContentInit,
    booleanAttribute,
    ChangeDetectionStrategy,
    Component,
    HostListener,
    Injector,
    Input,
    OnChanges,
    OnDestroy,
    OnInit,
    SimpleChanges,
    ViewEncapsulation,
} from '@angular/core';
import { AjaxActionService } from '@spryker/ajax-action';
import { Observable, of, Subject } from 'rxjs';
import { catchError, finalize, map, switchMap, takeUntil } from 'rxjs/operators';

interface SubmitEvent extends Event {
    submitter: HTMLElement | null;
}

interface FormSubmission {
    form: HTMLFormElement;
    event?: SubmitEvent;
    isAjax: boolean;
}

interface ActionResponse {
    actions?: { type?: string }[];
}

const REDIRECT_ACTION_TYPE = 'redirect';
const CSRF_TOKEN_SELECTOR = 'input[name$="[_token]"]';

@Component({
    standalone: false,
    selector: 'mp-mfa-handler',
    templateUrl: './mfa-handler.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    encapsulation: ViewEncapsulation.None,
})
export class MfaHandlerComponent implements OnChanges, OnInit, AfterContentInit, OnDestroy {
    @Input() formSelector: string;
    @Input() url: string;
    @Input() ajaxFormSelector: string;
    @Input({ transform: booleanAttribute }) isLogin = false;
    private formSubmission$ = new Subject<FormSubmission>();
    private destroyed$ = new Subject<void>();

    private formSubmitHandler: ((event: Event) => void) | null = null;
    private ajaxFormSubmitHandler: ((event: Event) => void) | null = null;
    private isLoginSubmitted = false;
    private isCsrfTokenStale = false;

    constructor(
        private httpClient: HttpClient,
        private ajaxActionService: AjaxActionService,
        private injector: Injector,
    ) {}

    ngOnInit(): void {
        this.formSubmission$
            .pipe(
                switchMap((submission) => this.processFormSubmission(submission)),
                catchError((response) => of(response)),
                takeUntil(this.destroyed$),
            )
            .subscribe((response) => {
                this.ajaxActionService.handle(response, this.injector);
                this.releaseLoginSubmission(response);
            });
    }

    ngOnChanges(changes: SimpleChanges): void {
        if (
            this.formSelector &&
            this.url &&
            changes.formSelector?.previousValue !== changes.formSelector?.currentValue
        ) {
            this.setupFormHandler();
        }

        if (
            this.ajaxFormSelector &&
            this.url &&
            changes.ajaxFormSelector?.previousValue !== changes.ajaxFormSelector?.currentValue
        ) {
            this.setupAjaxFormHandler();
        }
    }

    ngAfterContentInit(): void {
        if (this.formSelector && this.url) {
            this.setupFormHandler();
        }

        if (this.ajaxFormSelector && this.url) {
            this.setupAjaxFormHandler();
        }
    }

    ngOnDestroy(): void {
        this.destroyed$.next();
        this.destroyed$.complete();
    }

    @HostListener('window:pageshow', ['$event'])
    onPageShow(event: PageTransitionEvent): void {
        if (event.persisted) {
            this.isLoginSubmitted = false;
        }
    }

    private setupFormHandler(): void {
        const formElement = document.querySelector(this.formSelector) as HTMLFormElement;
        if (!formElement) {
            console.error(`MFA Handler: No element found with selector "${this.formSelector}"`);
            return;
        }

        if (this.formSubmitHandler) {
            formElement.removeEventListener('submit', this.formSubmitHandler);
        }

        this.formSubmitHandler = (event: Event) => {
            const submitEvent = event as SubmitEvent;
            if (
                formElement.hasAttribute('data-locked') ||
                (submitEvent.submitter && submitEvent.submitter.hasAttribute('data-locked'))
            ) {
                return;
            }

            event.preventDefault();

            if (this.isLoginSubmitted) {
                return;
            }

            this.isLoginSubmitted = this.isLogin;
            this.sendFormData(formElement);
        };

        formElement.addEventListener('submit', this.formSubmitHandler);
    }

    private releaseLoginSubmission(response: unknown): void {
        if (this.isRedirectResponse(response)) {
            return;
        }

        this.isLoginSubmitted = false;
    }

    private isRedirectResponse(response: unknown): boolean {
        const actions = (response as ActionResponse | null)?.actions;

        return Array.isArray(actions) && actions.some((action) => action?.type === REDIRECT_ACTION_TYPE);
    }

    private setupAjaxFormHandler(): void {
        const ajaxFormElement = document.querySelector(this.ajaxFormSelector) as HTMLElement;
        if (!ajaxFormElement) {
            console.error(`MFA Handler: No ajax form element found with selector "${this.ajaxFormSelector}"`);
            return;
        }

        const formElement = ajaxFormElement.querySelector('form') as HTMLFormElement;
        if (!formElement) {
            console.error(`MFA Handler: No form element found within ajax form "${this.ajaxFormSelector}"`);
            return;
        }

        if (this.ajaxFormSubmitHandler) {
            formElement.removeEventListener('submit', this.ajaxFormSubmitHandler, true);
        }

        this.ajaxFormSubmitHandler = (event: Event) => {
            const submitEvent = event as SubmitEvent;
            if (
                formElement.hasAttribute('data-locked') ||
                (submitEvent.submitter && submitEvent.submitter.hasAttribute('data-locked'))
            ) {
                return;
            }

            event.preventDefault();
            event.stopPropagation();
            this.sendAjaxFormData(formElement, submitEvent);
        };

        formElement.addEventListener('submit', this.ajaxFormSubmitHandler, true);
    }

    private sendFormData(form: HTMLFormElement): void {
        this.formSubmission$.next({ form, isAjax: false });
    }

    private sendAjaxFormData(form: HTMLFormElement, event: SubmitEvent): void {
        this.formSubmission$.next({ form, event, isAjax: true });
    }

    private processFormSubmission(submission: FormSubmission): Observable<unknown> {
        const { form, event, isAjax } = submission;

        if (!isAjax || !event) {
            return this.refreshStaleCsrfToken(form).pipe(
                switchMap(() => {
                    const formData = new FormData(form);
                    formData.append('form_selector', this.formSelector);

                    return this.makeRequest(formData);
                }),
                finalize(() => (this.isCsrfTokenStale = this.isLogin)),
            );
        }

        const formData = new FormData(form);

        const submitElement = event.submitter;
        if (submitElement) {
            const submitName = submitElement.getAttribute('name');
            const submitValue = submitElement.getAttribute('value') ?? '';

            if (submitName) {
                formData.append(submitName, submitValue);
            }
        }

        formData.append('ajax_form_selector', this.ajaxFormSelector);
        return this.makeRequest(formData);
    }

    private refreshStaleCsrfToken(form: HTMLFormElement): Observable<void> {
        const tokenInput = form.querySelector<HTMLInputElement>(CSRF_TOKEN_SELECTOR);

        if (!this.isCsrfTokenStale || !tokenInput) {
            return of(undefined);
        }

        return this.httpClient.get(window.location.href, { responseType: 'text' }).pipe(
            map((html) => {
                const page = new DOMParser().parseFromString(html, 'text/html');
                const freshTokenInput = page.querySelector<HTMLInputElement>(`input[name="${tokenInput.name}"]`);

                if (!freshTokenInput) {
                    console.error('MFA Handler: the login page returned no CSRF token, the login attempt will fail.');

                    return;
                }

                tokenInput.value = freshTokenInput.value;
            }),
            catchError((error) => {
                console.error('MFA Handler: refreshing the login CSRF token failed.', error);

                return of(undefined);
            }),
        );
    }

    private makeRequest(formData: FormData): Observable<unknown> {
        return this.httpClient.post<unknown>(this.url, formData);
    }
}
